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
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { RulesFile } from "@laojiaogo/contracts/rule.ts";
import type { RawEvent } from "@laojiaogo/contracts/event.ts";
import { parseReceipt, type CardView } from "@laojiaogo/contracts/card.ts";
import { cardFactsOf, decide, decideCardAnswer, deliveryKey, evolve } from "@laojiaogo/kernel/decide.ts";
import {
  expandPrompt,
  loadRulesWithWorkflows,
  loadWorkflows,
  parseStepRuleName,
  stepDoneType,
} from "@laojiaogo/kernel/workflow.ts";
import { addWechatDraft, wechatCredentialsFrom } from "@laojiaogo/kernel/publish-wechat.ts";
import { titleOf } from "@laojiaogo/kernel/publish-wechat.ts";
import { toCardView } from "@laojiaogo/kernel/card-view.ts";
import { channelsFromEnv } from "@laojiaogo/kernel/channel.ts";
import { feishuChannel, type FeishuAnswerLike } from "@laojiaogo/kernel/feishu-channel.ts";
import type { FeishuCardSource } from "@laojiaogo/kernel/feishu.ts";
import { deliveryDue } from "@laojiaogo/kernel/delivery.ts";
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
const WORKFLOWS_DIR = process.env.LAOJIAOGO_WORKFLOWS ?? join(ROOT, "workflows");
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
  // rules.json 是手写的规则；workflows/*.json 是编排，编译成普通规则后合并。
  // 内核不需要知道「工作流」的存在。
  return loadRulesWithWorkflows(RULES_PATH, WORKFLOWS_DIR);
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

  // 发布动作不是 Agent：不 spawn，直接调发布适配器。
  if (run.to.startsWith("publish:")) return runPublish(run);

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

  // 事件只带资料：触发事件的 payload 通过模板进提示词（{{payload.x}}、{{output}}）。
  // 回答的内容原样交给 Agent：它是资料，不是指令。
  const dataPrompt = expandPrompt(rule.prompt, run.trigger?.payload ?? {});
  const answerText = run.answers
    .map((answer) => {
      const picked = answer.choice ?? answer.text ?? "";
      return `【${answer.title}】${picked}`;
    })
    .join("\n");

  const prompt = answerText
    ? `${dataPrompt}\n\n你的卡片已经有了本人的回答，接着把它做完：\n${answerText}`
    : dataPrompt;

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

/**
 * 发布动作：把上一步的产出（payload.output）发到指定通道。
 *
 * 通道不靠 spawn，直接调适配器；凭据只从环境变量来，缺就明确报缺哪个。
 */
async function runPublish(run: ActiveRun): Promise<{
  ok: boolean;
  note: string;
  output: string;
  text: string;
  session: null;
  identity: null;
}> {
  const channel = run.to.slice("publish:".length);
  if (channel !== "wechat-draft") {
    return { ok: false, note: `没有这个发布通道：${channel}`, output: "", text: "", session: null, identity: null };
  }
  const output = run.trigger?.payload.output;
  if (typeof output !== "string" || output.trim() === "") {
    return {
      ok: false,
      note: "发布步骤没有拿到上一步的产出（payload.output 为空）",
      output: "",
      text: "",
      session: null,
      identity: null,
    };
  }
  const { credentials, unavailable } = wechatCredentialsFrom(process.env);
  if (!credentials) {
    return { ok: false, note: unavailable ?? "凭据缺失", output: "", text: "", session: null, identity: null };
  }
  try {
    const mediaId = await addWechatDraft(credentials, {
      title: titleOf(output),
      markdown: output,
      author: "LaojiaoGO",
    });
    console.log(`[worker] 已同步到公众号草稿箱：${mediaId}`);
    return {
      ok: true,
      note: `草稿已建：${mediaId}`,
      output: mediaId,
      text: `已同步到微信公众号草稿箱（media_id ${mediaId}），去后台检查后可发布。`,
      session: null,
      identity: null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[worker] 公众号草稿同步失败：${message}`);
    return { ok: false, note: message, output: "", text: "", session: null, identity: null };
  }
}

const log = new FactLog(join(DATA_DIR, "facts.db"));
const handled = new Set<number>();
const deferred = new Set<number>();
const channels = channelsFromEnv(process.env);

/**
 * 飞书通道：只有配了 lark-cli 才建。
 *
 * 没配就不建——长连接是常驻的，没用的连接白占着飞书那边唯一监听的名额。
 */
const feishu = process.env.LAOJIAOGO_CHANNEL_FEISHU_CLI ? feishuChannel({
  program: process.env.LAOJIAOGO_CHANNEL_FEISHU_CLI,
  prefixArgs: process.env.LAOJIAOGO_CHANNEL_FEISHU_CLI_ARGS
    ? process.env.LAOJIAOGO_CHANNEL_FEISHU_CLI_ARGS.split(" ").filter(Boolean)
    : undefined,
  user: process.env.LAOJIAOGO_CHANNEL_FEISHU_USER,
}) : null;

/**
 * 本地视图：启动时全量重放一次，之后每轮只应用新事实。
 * 不每轮全量重放——历史长了那是 O(n²)。
 */
let view = log.view();

/** 把卡片送给所有通道。送不出去不影响卡片本身——它还在那儿等你从链接回答。 */
async function deliver(card: CardView): Promise<void> {
  if (channels.length === 0 && !feishu) return;
  for (const channel of channels) {
    try {
      await channel.send({ card, link: card.link ?? "" });
      console.log(`[worker] 已送达 ${channel.name}：#${card.id} ${card.title}`);
    } catch (error) {
      console.error(`[worker] ${channel.name} 送不出去：${error instanceof Error ? error.message : error}`);
    }
  }
  if (!feishu) return;
  const record = view.deliveries[deliveryKey(card.id, feishu.name)];
  try {
    // 已经送过就改那条消息：结算后要把卡片改成已处理的样子。
    const ref = record?.deliveredAt !== null && record?.ref ? record.ref : null;
    const sent = await feishu.send({ card: feishuCardOf(card.id), ref });
    const fact: Fact = {
      kind: "card.delivered",
      seq: view.seq + 1,
      at: Date.now(),
      card: card.id,
      channel: feishu.name,
      ref: sent,
    };
    view = evolve(view, fact);
    log.append([fact]);
    console.log(`[worker] 已送达 ${feishu.name}：#${card.id} ${card.title}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const fact: Fact = {
      kind: "card.deliveryFailed",
      seq: view.seq + 1,
      at: Date.now(),
      card: card.id,
      channel: feishu.name,
      error: message.slice(0, 300),
    };
    view = evolve(view, fact);
    log.append([fact]);
    console.error(`[worker] ${feishu.name} 送不出去：${message}`);
  }
}

/**
 * 飞书里有人点了卡片：把这次点击交给内核裁决。
 *
 * 只有持有者能回答（`LAOJIAOGO_CHANNEL_FEISHU_USER` 配的人），
 * 而且回答必须来自我们送出去的那条消息。
 */
async function onFeishuAnswer(answer: FeishuAnswerLike): Promise<void> {
  const rules = loadRules();
  const card = view.cards[answer.card];
  if (!card) return;
  const record = view.deliveries[deliveryKey(answer.card, feishu?.name ?? "feishu")];
  // 回答必须来自我们送出去的那条消息：别人伪造的点击不算。
  if (!record?.ref || record.ref !== answer.ref) {
    console.error(`[worker] 飞书卡片 #${answer.card} 的点击不是我们送出去的那条，不认`);
    return;
  }
  const result = decideCardAnswer(
    view,
    answer.card,
    { choice: answer.choice ?? undefined, text: answer.text ?? undefined, by: answer.by },
    Date.now(),
    rules,
  );
  if (result.error) {
    console.error(`[worker] 飞书回答没被收下：${result.error}`);
    return;
  }
  log.append(result.facts);
  for (const fact of result.facts) view = evolve(view, fact);
  console.log(`[worker] 收到飞书回答：#${answer.card} by ${answer.by}`);
  // 卡片状态变了（按钮该去掉、结果该写上），飞书那条消息要跟着改。
  await refreshFeishu(answer.card);
}

/**
 * 把内核里的卡片转成飞书通道要的样子。
 *
 * 卡片链接由主密钥派生（`toCardView`），所以要走那一层，不能直接读内核状态。
 */
function feishuCardOf(cardId: number): FeishuCardSource {
  const card = view.cards[cardId];
  const viewOf = toCardView(card, env);
  return {
    id: viewOf.id,
    kind: viewOf.kind,
    state: viewOf.state,
    title: viewOf.title,
    text: viewOf.text,
    options: viewOf.options,
    recommend: viewOf.recommend,
    choice: viewOf.choice,
    answer: viewOf.answer,
    result: viewOf.result,
    rule: viewOf.rule,
    link: viewOf.link,
  };
}

/**
 * 卡片状态变了要更新飞书那条消息：按钮没了、结果写上去了。
 *
 * 已经送出去过的卡片才需要更新；没送出去的不用管（重试时会送最新的样子）。
 */
async function refreshFeishu(cardId: number): Promise<void> {
  if (!feishu) return;
  const card = view.cards[cardId];
  const record = view.deliveries[deliveryKey(cardId, feishu.name)];
  if (!card || !record?.deliveredAt || !record.ref) return;
  try {
    await feishu.send({ card: feishuCardOf(cardId), ref: record.ref });
  } catch (error) {
    console.error(
      `[worker] 飞书卡片 #${cardId} 更新不了：${error instanceof Error ? error.message : error}`,
    );
  }
}

/**
 * 重试送不出去的通知。
 *
 * 节奏照 agent-autoloop：越往后隔得越久，试满一小时放弃。
 */
async function retryDeliveries(): Promise<void> {
  if (!feishu) return;
  const now = Date.now();
  for (const record of Object.values(view.deliveries)) {
    if (record.channel !== feishu.name) continue;
    if (!deliveryDue(record, now)) continue;
    const card = view.cards[record.card];
    if (!card) continue;
    // 已经送成功的不会再进来（deliveryDue 挡掉了），这里都是没送出去的。
    try {
      const sent = await feishu.send({ card: feishuCardOf(card.id), ref: record.ref });
      const fact: Fact = {
        kind: "card.delivered",
        seq: view.seq + 1,
        at: Date.now(),
        card: card.id,
        channel: feishu.name,
        ref: sent,
      };
      view = evolve(view, fact);
      log.append([fact]);
      console.log(`[worker] 补送成功：#${card.id} ${card.title}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fact: Fact = {
        kind: "card.deliveryFailed",
        seq: view.seq + 1,
        at: Date.now(),
        card: card.id,
        channel: feishu.name,
        error: message.slice(0, 300),
      };
      view = evolve(view, fact);
      log.append([fact]);
      console.error(`[worker] ${feishu.name} 还是送不出去：${message}`);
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
    let openAskCards = 0;
    if (receipt) {
      const cardFacts = cardFactsOf(view, run.run, run.rule, receipt, Date.now());
      for (const fact of cardFacts) {
        facts.push(fact);
        view = evolve(view, fact);
        if (fact.kind === "card.opened") {
          const card = view.cards[fact.card];
          if (card) await deliver(toCardView(card, env));
          // 待答的提问卡拦住链条：等你拍板，回答后的那一轮再派下一步。
          if (card && card.kind === "ask" && card.state === "open") openAskCards += 1;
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

    // 工作流步骤跑完了：把产出打包成下一步的步骤事件，链条接着走。
    // 本轮开了待答的提问卡就不派：等你拍板，回答后的那一轮再继续。
    // 发布步骤是终点，不再发事件；步骤失败链条就停（结局已经记进 run.finished）。
    if (result.ok && openAskCards > 0) {
      console.log(`[worker] 本轮开出 ${openAskCards} 张待答卡片，工作流等你拍板后再继续`);
    } else if (result.ok) {
      const step = parseStepRuleName(run.rule);
      const workflows = loadWorkflows(WORKFLOWS_DIR);
      const workflow = workflows.find((wf) => wf.id === step?.workflowId);
      const index = workflow?.steps.findIndex((s) => s.id === step?.stepId) ?? -1;
      const next = index >= 0 ? workflow?.steps[index + 1] : undefined;
      if (step && workflow && next) {
        // 触发事件的 payload 是资料。回答重跑的那一轮触发事件只有卡片回答——
        // 原始资料（热点条目等）从被回答那轮的触发事件里找回来。
        let data = run.trigger?.payload ?? {};
        if (typeof data.card === "number") {
          const originRun = view.cards[data.card]?.run ?? null;
          const originPayload = originRun !== null ? view.triggers[originRun]?.payload : undefined;
          if (originPayload) data = { ...originPayload, ...data };
        }
        // resumeRun 指回刚结束的这轮：下一步配了 resume 就接回它的会话。
        const stepEvent: RawEvent & { hops: number; resumeRun: number } = {
          source: "agent",
          type: stepDoneType(workflow.id, next.id),
          subject: `wf/${workflow.id}/${step.stepId}#${run.run}`,
          payload: {
            // 资料透传：触发这一轮的事件 payload（热点条目等）原样带给下一步，
            // 再叠上这一步的产出。
            ...data,
            output: result.text.slice(0, 20_000),
          },
          hops: 0,
          resumeRun: run.run,
        };
        const stepFacts = decide(view, { kind: "event", event: stepEvent }, rules, Date.now());
        for (const stepFact of stepFacts) {
          facts.push(stepFact);
          view = evolve(view, stepFact);
        }
        console.log(`[worker] 工作流 ${workflow.id} 步 ${step.stepId} 完成，派出下一步 ${next.id}`);
      }
    }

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

    // 卡片结算了，飞书那条消息要改：按钮去掉、结果写上去。
    for (const fact of facts) {
      if (fact.kind === "card.decided" || fact.kind === "card.closed") {
        await refreshFeishu(fact.card);
      }
    }
  }
  // 应用其它进程（api）写进来的新事实。
  for (const fact of log.since(view.seq)) view = evolve(view, fact);
  // 送不出去的通知再试一次。
  await retryDeliveries();
}

console.log(`[worker] polling every ${POLL_INTERVAL}ms, data dir: ${DATA_DIR}`);
const timer = setInterval(() => {
  void tick().catch((error) => console.error("[worker] tick failed:", error));
}, POLL_INTERVAL);

// 飞书卡片点击的常驻监听。
if (feishu) {
  feishu.listen((answer) => {
    void onFeishuAnswer(answer).catch((error) =>
      console.error("[worker] 飞书回答处理失败:", error),
    );
  });
  console.log("[worker] 飞书通道已接上，等卡片点击");
}

function shutdown(): void {
  clearInterval(timer);
  log.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
