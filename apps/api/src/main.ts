/**
 * API 进程：中台对外的口子。
 *
 * 骨架阶段只做三件事：
 * 1. 收事件（POST /api/events）
 * 2. 报状态（GET /api/health、GET /api/state）
 * 3. 收规则（GET /api/rules，只读；规则文件改动靠重新加载）
 *
 * 用 Node 内置 http，不引框架：口子很少，换实现成本低。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseRawEvent } from "@laojiaogo/contracts/event.ts";
import { parseRulesFile, type RulesFile } from "@laojiaogo/contracts/rule.ts";
import { decide } from "@laojiaogo/kernel/decide.ts";
import { FactLog } from "@laojiaogo/store/factlog.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const DATA_DIR = process.env.LAOJIAOGO_DATA_DIR ?? join(ROOT, ".data");
const RULES_PATH = process.env.LAOJIAOGO_RULES ?? join(ROOT, "rules.json");
const PORT = Number(process.env.LAOJIAOGO_API_PORT ?? 3001);

function loadRules(): RulesFile {
  const text = readFileSync(RULES_PATH, "utf8");
  return parseRulesFile(JSON.parse(text));
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const log = new FactLog(join(DATA_DIR, "facts.db"));

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  try {
    if (req.method === "GET" && url.pathname === "/api/health") {
      const view = log.view();
      json(res, 200, { ok: true, seq: view.seq, active: Object.keys(view.active).length });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      const view = log.view();
      json(res, 200, {
        seq: view.seq,
        running: view.running,
        active: Object.values(view.active),
        nextRun: view.nextRun,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/rules") {
      json(res, 200, loadRules());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/events") {
      const raw = await readBody(req);
      const event = parseRawEvent(JSON.parse(raw));
      const rules = loadRules();
      const now = Date.now();
      // 读到最新视图再决策：视图落后于日志会重复派活。
      const view = log.view();
      const facts = decide(view, { kind: "event", event }, rules, now);
      log.append(facts);
      json(res, 202, { accepted: facts.length > 0, facts: facts.map((f) => f.kind) });
      return;
    }

    json(res, 404, { error: "not found" });
  } catch (error) {
    json(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.listen(PORT, () => {
  console.log(`[api] listening on http://127.0.0.1:${PORT}`);
  console.log(`[api] data dir: ${DATA_DIR}`);
  console.log(`[api] rules: ${RULES_PATH}`);
});

function shutdown(): void {
  console.log("[api] shutting down");
  server.close(() => {
    log.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
