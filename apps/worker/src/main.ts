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
import { evolve } from "@laojiaogo/kernel/decide.ts";
import type { ActiveRun } from "@laojiaogo/kernel/view.ts";
import { FactLog } from "@laojiaogo/store/factlog.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const DATA_DIR = process.env.LAOJIAOGO_DATA_DIR ?? join(ROOT, ".data");
const RULES_PATH = process.env.LAOJIAOGO_RULES ?? join(ROOT, "rules.json");
const POLL_INTERVAL = Number(process.env.LAOJIAOGO_POLL_MS ?? 2000);

function loadRules(): RulesFile {
  return parseRulesFile(JSON.parse(readFileSync(RULES_PATH, "utf8")));
}

/**
 * 跑一个 Agent。它只负责把最后一条回复交回来；
 * 需要人拍板时由 Agent 在回复里附上结构化块，本进程只做转发。
 */
function runAgent(run: ActiveRun, rules: RulesFile): Promise<{ ok: boolean; note: string }> {
  const agent = rules.agents[run.to];
  const rule = rules.rules.find((r) => r.name === run.rule);
  if (!agent || !rule) {
    return Promise.resolve({ ok: false, note: `规则 ${run.rule} 或 Agent ${run.to} 不存在` });
  }

  return new Promise((resolve) => {
    // program 里的 {prompt} 占位符换成规则提示词，不拼进 shell。
    const args = agent.program.split(" ").map((part) => (part === "{prompt}" ? rule.prompt : part));
    const child = spawn(args[0], args.slice(1), { cwd: run.cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.on("error", (error) => resolve({ ok: false, note: error.message }));
    child.on("close", (code) =>
      resolve({ ok: code === 0, note: out.trim().split("\n").slice(-1)[0] ?? `退出码 ${code}` }),
    );
  });
}

const log = new FactLog(join(DATA_DIR, "facts.db"));
const handled = new Set<number>();

/**
 * 本地视图：启动时全量重放一次，之后每轮只应用新事实。
 * 不每轮全量重放——历史长了那是 O(n²)。
 */
let view = log.view();

async function tick(): Promise<void> {
  const rules = loadRules();
  for (const run of Object.values(view.active)) {
    if (handled.has(run.run)) continue;
    handled.add(run.run);
    console.log(`[worker] run ${run.run} rule=${run.rule} to=${run.to} cwd=${run.cwd}`);
    const result = await runAgent(run, rules);
    const fact = {
      kind: "run.finished" as const,
      seq: view.seq + 1,
      at: Date.now(),
      run: run.run,
      ok: result.ok,
      note: result.note,
    };
    log.append([fact]);
    view = evolve(view, fact);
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
