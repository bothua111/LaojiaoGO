/**
 * Worker 进程：领活、跑 Agent、提交回执。
 *
 * 与 API 分开（照 AIHOT 的 api/worker 分离）：
 * - API 只收事件和报状态，不跑长任务
 * - Worker 跑 Agent，读写事实日志
 *
 * 骨架阶段：轮询事实日志，发现被派发的轮次就跑对应 Agent，跑完写回执。
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseRulesFile, type RulesFile } from "@laojiaogo/contracts/rule.ts";
import { parseReceipt, type CardView } from "@laojiaogo/contracts/card.ts";
import { cardFactsOf, evolve } from "@laojiaogo/kernel/decide.ts";
import { toCardView } from "@laojiaogo/kernel/card-view.ts";
import { channelsFromEnv } from "@laojiaogo/kernel/channel.ts";
import { expandArgs, resolveAgent } from "@laojiaogo/kernel/agents.ts";
import { runWindowsAgent } from "@laojiaogo/kernel/windows-bridge.ts";
import { processIdentity, tryClaim, type ProcessIdentity } from "@laojiaogo/kernel/lease.ts";
import type { Environment } from "@laojiaogo/kernel/credentials.ts";
import type { ActiveRun } from "@laojiaogo/kernel/view.ts";
import type { Fact } from "@laojiaogo/kernel/view.ts";
import { FactLog } from "@laojiaogo/store/factlog.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const DATA_DIR = process.env.LAOJIAOGO_DATA_DIR ?? join(ROOT, ".data");
const RULES_PATH = process.env.LAOJIAOGO_RULES ?? join(ROOT, "rules.json");
const POLL_INTERVAL = Number(process.env.LAOJIAOGO_POLL_MS ?? 2000);
const API_PORT = Number(process.env.LAOJIAOGO_API_PORT ?? 3101);
const PUBLIC_URL = process.env.LAOJIAOGO_PUBLIC_URL ?? `http://127.0.0.1:${API_PORT}`;

/** 主密钥：卡片链接凭据由它派生，api 与 worker 必须用同一个。 */
const SECRET = process.env.LAOJIAOGO_SECRET ?? "local-dev-secret";
const env: Environment = { secret: SECRET, publicUrl: PUBLIC_URL };

/**
 * 本次 worker 进程的唯一标记。
 *
 * 进程身份用它区分「还是不是那个进程」——PID 会复用，光看 pid 不够。
 * 每轮 spawn 都带一个新的。
 */
const SPAWN_TOKEN = process.env.LAOJIAOGO_SPAWN_TOKEN ?? `w${process.pid}-${Date.now()}`;

function loadRules(): RulesFile {
  return parseRulesFile(JSON.parse(readFileSync(RULES_PATH, "utf8")));
}

/**
 * 跑一个 Agent。它只负责把最后一条回复交回来；
 * 需要人拍板时由 Agent 在回复里附上结构化块，本进程只做转发。
 *
 * 两种类型：
 * - `native`：Linux 原生 CLI，直接 spawn。
 * - `windows`：Windows 侧 CLI，直接 spawn 它的 `.exe`（WSL2 的 interop 会转）。
 *
 * 鉴权有两条互斥的路（`login` 走产品账号，`gateway` 走自带 key + 自定义网关），
 * 启动前就定好，不做「先登录失败再降级」。
 */
async function runAgent(
  run: ActiveRun,
  rules: RulesFile,
  onSpawn?: (identity: ProcessIdentity) => void,
): Promise<{
  ok: boolean;
  note: string;
  output: string;
  text: string;
  session: string | null;
  /** 进程身份：会话占用要靠它认「还是不是原来那个进程」。 */
  identity: ProcessIdentity | null;
}> {
  const agent = rules.agents[run.to];
  const rule = rules.rules.find((r) => r.name === run.rule);
  if (!agent || !rule) {
    return {
      ok: false,
      note: `规则 ${run.rule} 或 Agent ${run.to} 不存在`,
      output: "",
      text: "",
      session: null,
      identity: null,
    };
  }

  const resolved = resolveAgent(run.to, agent);

  // 鉴权没就绪（走网关但缺密钥）就直接回，不去 spawn 一个必然失败的进程。
  if (resolved.unavailable) {
    return { ok: false, note: resolved.unavailable, output: "", text: "", session: null, identity: null };
  }

  // 回答的内容原样交给 Agent：它是资料，不是指令。
  const answerText = run.answers
    .map((answer) => {
      const picked = answer.choice ?? answer.text ?? "";
      return `【${answer.title}】${picked}`;
    })
    .join("\n");

  const prompt = answerText
    ? `${rule.prompt}\n\n你的卡片已经有了本人的回答，接着把它做完：\n${answerText}`
    : rule.prompt;

  // 参数模板展开：{prompt} 换成提示词，{resume} 换成要接着的会话，
  // {answers} 换成回答。模板选续接版还是新会话版看有没有要接着的会话。
  const template = run.resume && resolved.resumeArgs ? resolved.resumeArgs : resolved.args;
  const args = expandArgs(template, prompt, run.resume, answerText);

  const env = {
    ...process.env,
    ...(run.resume ? { LAOJIAOGO_RESUME: run.resume } : {}),
    ...(answerText ? { LAOJIAOGO_ANSWERS: answerText } : {}),
  };

  if (resolved.type === "windows") {
    let identity: ProcessIdentity | null = null;
    const result = await runWindowsAgent({
      command: resolved.program,
      args,
      cwd: run.cwd,
      env: { ...resolved.env, ...env },
      // 进程一起手就记身份：worker 自己崩了的话，Agent 可能还活着。
      onSpawn: (pid) => {
        identity = processIdentity(pid, SPAWN_TOKEN);
        onSpawn?.(identity);
      },
    });
    const output = `${result.stdout}\n${result.stderr}`.trim();
    const session = readSession(output, resolved.readSession) ?? run.resume ?? null;
    return {
      ok: result.code === 0,
      note: output.split("\n").slice(-1)[0] ?? `退出码 ${result.code}`,
      output,
      text: resolved.readText ? resolved.readText(output) : output,
      session,
      identity,
    };
  }

  return new Promise((resolve) => {
    const child = spawn(resolved.program, args, {
      cwd: run.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // 会话与回答同时走环境变量：命令行参数放不下长文本，
      // 而且真实 Agent（codex、claude）也习惯从环境或 stdin 读补充资料。
      env: { ...resolved.env, ...env },
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    const identity = child.pid ? processIdentity(child.pid, SPAWN_TOKEN) : null;
    if (identity) onSpawn?.(identity);
    child.on("error", (error) =>
      resolve({ ok: false, note: error.message, output: out, text: out, session: null, identity }),
    );
    child.on("close", (code) => {
      const session = readSession(out, resolved.readSession) ?? run.resume ?? null;
      resolve({
        ok: code === 0,
        note: out.trim().split("\n").slice(-1)[0] ?? `退出码 ${code}`,
        output: out,
        text: resolved.readText ? resolved.readText(out) : out,
        session,
        identity,
      });
    });
  });
}

/** 从输出里读出会话编号。读不出来就是没有会话。 */
function readSession(output: string, pattern?: string): string | null {
  if (!pattern) return null;
  const match = new RegExp(pattern).exec(output);
  return match?.[1] ?? null;
}

const log = new FactLog(join(DATA_DIR, "facts.db"));
const handled = new Set<number>();
const deferred = new Set<number>();
const channels = channelsFromEnv(process.env);

/**
 * 本地视图：启动时全量重放一次，之后每轮只应用新事实。
 * 不每轮全量重放——历史长了那是 O(n²)。
 */
let view = log.view();

/** 把卡片送给所有通道。送不出去不影响卡片本身——它还在那儿等你从链接回答。 */
async function deliver(card: CardView): Promise<void> {
  if (channels.length === 0) return;
  for (const channel of channels) {
    try {
      await channel.send({ card, link: card.link ?? "" });
      console.log(`[worker] 已送达 ${channel.name}：#${card.id} ${card.title}`);
    } catch (error) {
      console.error(`[worker] ${channel.name} 送不出去：${error instanceof Error ? error.message : error}`);
    }
  }
}

async function tick(): Promise<void> {
  const rules = loadRules();
  for (const run of Object.values(view.active)) {
    if (handled.has(run.run)) continue;

    // 要续接一个会话之前，先裁决它能不能占。
    // 持有者还活着 / 生死不明 → 拒绝，这一轮先不跑，下一拍再试（不标记 handled）。
    let fence = 1;
    if (run.resume) {
      const lease = view.leases[run.resume];
      const ad = tryClaim(lease, Date.now(), false);
      if (!ad.granted) {
        if (!deferred.has(run.run)) {
          deferred.add(run.run);
          console.log(`[worker] run ${run.run} 暂缓：会话 ${run.resume} 被占用（${ad.reason}）`);
        }
        continue;
      }
      fence = ad.fence;
    }

    handled.add(run.run);
    console.log(
      `[worker] run ${run.run} rule=${run.rule} to=${run.to} cwd=${run.cwd}` +
        (run.resume ? ` resume=${run.resume}` : "") +
        (run.answers.length > 0 ? ` 收到 ${run.answers.length} 条回答` : ""),
    );

    // 起手就占用会话（也就是启动前把占约写进事实日志）：
    // 如果本 worker 崩了，Agent 进程可能还活着，下一个 worker 靠这条占约认出来。
    const result = await runAgent(run, rules, (identity) => {
      if (!run.resume) return;
      const claim: Fact = {
        kind: "run.claimed",
        seq: view.seq + 1,
        at: Date.now(),
        run: run.run,
        session: run.resume,
        owner: identity,
        fence,
      };
      view = evolve(view, claim);
      log.append([claim]);
    });

    const facts: Fact[] = [];
    // 会话编号记下来：卡片要接回它，下一轮也要接着它。
    // 接着上轮的会话时也要记——这一轮自己开的卡片得知道它属于哪个会话。
    if (result.session && view.sessions[run.run] !== result.session) {
      const started: Fact = {
        kind: "run.started",
        seq: view.seq + 1,
        at: Date.now(),
        run: run.run,
        session: result.session,
      };
      facts.push(started);
      view = evolve(view, started);
    }

    // Agent 的最后一条回复里可能有回执：ask 是提问，notice 是通知。
    // 回执写错不重做业务——没有回执就只记结局。
    // 正文从工具的机器可读输出里取：直接找原始输出会被转义过的引号绊住。
    const { receipt, summary } = parseReceipt(result.text);
    if (receipt) {
      const cardFacts = cardFactsOf(view, run.run, run.rule, receipt, Date.now());
      for (const fact of cardFacts) {
        facts.push(fact);
        view = evolve(view, fact);
        if (fact.kind === "card.opened") {
          const card = view.cards[fact.card];
          if (card) await deliver(toCardView(card, env));
        }
      }
      // 实际开出的可能比回执里写的少：同一个 key 的卡片还开着就不重复开。
      const opened = cardFacts.filter((f) => f.kind === "card.opened").length;
      if (opened > 0) {
        console.log(`[worker] 开出 ${opened} 张待答卡片`);
      } else if (receipt.ask.length > 0) {
        console.log(`[worker] 同 key 的卡片还开着，没有重复开`);
      }
    }

    const fact: Fact = {
      kind: "run.finished",
      seq: view.seq + 1,
      at: Date.now(),
      run: run.run,
      ok: result.ok,
      note: receipt ? summary || result.note : result.note,
    };
    facts.push(fact);
    view = evolve(view, fact);

    // 释放占约：我们亲眼看到进程退出了（close 事件），这是最硬的死亡证据。
    if (run.resume && view.leases[run.resume]) {
      const release: Fact = {
        kind: "run.released",
        seq: view.seq + 1,
        at: Date.now(),
        run: run.run,
        session: run.resume,
      };
      facts.push(release);
      view = evolve(view, release);
    }

    log.append(facts);
  }
  // 应用其它进程（api）写进来的新事实。
  for (const fact of log.since(view.seq)) view = evolve(view, fact);
}

console.log(`[worker] polling every ${POLL_INTERVAL}ms, data dir: ${DATA_DIR}`);
const timer = setInterval(() => {
  void tick().catch((error) => console.error("[worker] tick failed:", error));
}, POLL_INTERVAL);

function shutdown(): void {
  clearInterval(timer);
  log.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
