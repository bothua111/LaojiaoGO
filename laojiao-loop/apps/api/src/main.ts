/**
 * API 进程：中台对外的口子。
 *
 * 做的事：
 * 1. 收事件（POST /api/events）
 * 2. 报状态（GET /api/health、GET /api/state、GET /api/cards）
 * 3. 读规则（GET /api/rules，只读）
 * 4. 卡片页与回答（GET /c/:id/:at/:cred、POST 同路径）
 *
 * 用 Node 内置 http，不引框架：口子很少，换实现成本低。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseRawEvent } from "@laojiaogo/contracts/event.ts";
import type { RulesFile } from "@laojiaogo/contracts/rule.ts";
import { decide, decideCardAnswer } from "@laojiaogo/kernel/decide.ts";
import { cardPage, PAGE_HEADERS } from "@laojiaogo/kernel/card-page.ts";
import { workflowPage, WORKFLOW_PAGE_HEADERS, type WorkflowSummary } from "@laojiaogo/kernel/workflow-page.ts";
import { loadRulesWithWorkflows, loadWorkflows, parseWorkflow, type Workflow } from "@laojiaogo/kernel/workflow.ts";
import { toCardView } from "@laojiaogo/kernel/card-view.ts";
import { cardCredentialValid, type Environment } from "@laojiaogo/kernel/credentials.ts";
import { FactLog } from "@laojiaogo/store/factlog.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const DATA_DIR = process.env.LAOJIAOGO_DATA_DIR ?? join(ROOT, ".data");
const RULES_PATH = process.env.LAOJIAOGO_RULES ?? join(ROOT, "rules.json");
const WORKFLOWS_DIR = process.env.LAOJIAOGO_WORKFLOWS ?? join(ROOT, "workflows");
const PORT = Number(process.env.LAOJIAOGO_API_PORT ?? 3001);
const PUBLIC_URL = process.env.LAOJIAOGO_PUBLIC_URL ?? `http://127.0.0.1:${PORT}`;

/** 主密钥：卡片链接凭据由它派生。有卡片要发出去时必须设。 */
const SECRET = process.env.LAOJIAOGO_SECRET ?? "local-dev-secret";

const env: Environment = { secret: SECRET, publicUrl: PUBLIC_URL };

function loadRules(): RulesFile {
  // rules.json 是手写的规则；workflows/*.json 编译成普通规则后合并。
  return loadRulesWithWorkflows(RULES_PATH, WORKFLOWS_DIR);
}

/** 目录里全部工作流（含停用的），按文件名排序。 */
function loadAllWorkflows(): Workflow[] {
  return loadWorkflows(WORKFLOWS_DIR);
}

/** 工作流的对外摘要。 */
function summaryOf(workflows: Workflow[]): WorkflowSummary[] {
  return workflows.map((wf) => ({
    id: wf.id,
    name: wf.name,
    description: wf.description,
    enabled: wf.enabled,
    steps: wf.steps.map((step) => ({
      id: step.id,
      kind: step.kind,
      to: step.kind === "agent" ? (step.to ?? "") : `publish:${step.channel ?? ""}`,
    })),
  }));
}

/** 改一个工作流的启停：改的是本机 workflows/*.json，不是事实日志。 */
function setWorkflowEnabled(id: string, enabled: boolean): void {
  const names = readdirSync(WORKFLOWS_DIR).filter((name) => name.endsWith(".json"));
  for (const name of names) {
    const file = join(WORKFLOWS_DIR, name);
    const wf = parseWorkflow(JSON.parse(readFileSync(file, "utf8")));
    if (wf.id !== id) continue;
    if (wf.enabled === enabled) return;
    writeFileSync(file, `${JSON.stringify({ ...wf, enabled }, null, 2)}\n`, "utf8");
    return;
  }
  throw new Error(`没有编号为 ${id} 的工作流`);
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

/** 中台自己的密钥。命令行用 Bearer 头带过来。 */
const OWNER_KEY = process.env.LAOJIAOGO_OWNER_KEY ?? "";

function authorized(req: IncomingMessage): boolean {
  if (!OWNER_KEY) return true;
  const given = req.headers.authorization ?? "";
  return given === `Bearer ${OWNER_KEY}`;
}

/** 把内核里的卡片转成对外形状。 */
const viewOf = (card: NonNullable<ReturnType<typeof log.view>["cards"][number]>) => toCardView(card, env);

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
        cards: Object.values(view.cards).length,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/cards") {
      const view = log.view();
      const cards = Object.values(view.cards)
        .map(viewOf)
        .sort((a, b) => b.createdAt - a.createdAt);
      json(res, 200, { cards });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/rules") {
      json(res, 200, loadRules());
      return;
    }

    // 工作流：列表（JSON）、启停（POST）、查看页。
    if (req.method === "GET" && url.pathname === "/api/workflows") {
      json(res, 200, { workflows: summaryOf(loadAllWorkflows()) });
      return;
    }

    if (req.method === "POST" && /^\/api\/workflows\/([a-z0-9-]+)\/enabled$/.test(url.pathname)) {
      const id = url.pathname.split("/")[3];
      const contentType = req.headers["content-type"] ?? "";
      let enabled: boolean | undefined;
      let keyOk: boolean;
      let backToPage = false;
      if (contentType.includes("application/x-www-form-urlencoded")) {
        // 工作流页的表单：启停 + 操作密钥。
        const fields = new URLSearchParams(await readBody(req));
        enabled = fields.get("enabled") === "true" ? true : fields.get("enabled") === "false" ? false : undefined;
        keyOk = OWNER_KEY === "" || (fields.get("key") ?? "") === OWNER_KEY;
        backToPage = true;
      } else {
        if (!authorized(req)) {
          json(res, 401, { error: "没有这个密钥" });
          return;
        }
        const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
        enabled = body.enabled;
        keyOk = true;
      }
      if (!keyOk) {
        const message = "密钥不对，没有改";
        if (backToPage) {
          res.writeHead(303, { location: `/workflows?message=${encodeURIComponent(message)}` });
          res.end();
          return;
        }
        json(res, 401, { error: message });
        return;
      }
      if (typeof enabled !== "boolean") {
        json(res, 400, { error: "需要 enabled: true|false" });
        return;
      }
      try {
        setWorkflowEnabled(id, enabled);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (backToPage) {
          res.writeHead(303, { location: `/workflows?message=${encodeURIComponent(message)}` });
          res.end();
          return;
        }
        json(res, 400, { error: message });
        return;
      }
      const note = `${id} 已${enabled ? "启用" : "停用"}`;
      if (backToPage) {
        res.writeHead(303, { location: `/workflows?message=${encodeURIComponent(note)}` });
        res.end();
        return;
      }
      json(res, 200, { ok: true, id, enabled });
      return;
    }

    if (req.method === "GET" && (url.pathname === "/workflows" || url.pathname === "/wf")) {
      const message = url.searchParams.get("message");
      res.writeHead(200, WORKFLOW_PAGE_HEADERS);
      res.end(workflowPage(summaryOf(loadAllWorkflows()), message, OWNER_KEY !== ""));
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

    // 卡片页：/c/<编号>/<创建时间>/<凭据>
    const cardMatch = /^\/c\/(\d+)\/(\d+)\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (cardMatch) {
      const id = Number(cardMatch[1]);
      const at = Number(cardMatch[2]);
      const cred = cardMatch[3];
      if (!cardCredentialValid(env, id, at, cred)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("这张卡片不存在或链接已失效");
        return;
      }
      const view = log.view();
      const card = view.cards[id];
      if (!card) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("这张卡片不存在");
        return;
      }

      if (req.method === "GET") {
        res.writeHead(200, PAGE_HEADERS);
        res.end(cardPage(viewOf(card)));
        return;
      }

      if (req.method === "POST") {
        const form = new URLSearchParams(await readBody(req));
        const choiceRaw = form.get("choice");
        const text = form.get("text");
        const choice = choiceRaw === null ? undefined : Number(choiceRaw);
        const result = decideCardAnswer(
          view,
          id,
          { choice: Number.isInteger(choice) ? choice : undefined, text: text ?? undefined, by: "链接" },
          Date.now(),
          loadRules(),
        );
        if (result.error) {
          res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
          res.end(result.error);
          return;
        }
        log.append(result.facts);
        res.writeHead(303, { location: url.pathname, "content-type": "text/plain; charset=utf-8" });
        res.end("已经记下你的选择");
        return;
      }
    }

    // 命令行回答卡片：走中台自己的密钥，不经过卡片链接。
    const apiAnswer = /^\/api\/cards\/(\d+)\/answer$/.exec(url.pathname);
    if (apiAnswer && req.method === "POST") {
      if (!authorized(req)) {
        res.writeHead(401, { "content-type": "text/plain; charset=utf-8" });
        res.end("没有这个密钥");
        return;
      }
      const id = Number(apiAnswer[1]);
      const body = JSON.parse(await readBody(req)) as { choice?: number; text?: string };
      const view = log.view();
      const result = decideCardAnswer(
        view,
        id,
        { choice: body.choice, text: body.text, by: "命令行" },
        Date.now(),
        loadRules(),
      );
      if (result.error) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end(result.error);
        return;
      }
      log.append(result.facts);
      json(res, 200, { ok: true, card: id });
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
  console.log(`[api] public url: ${PUBLIC_URL}`);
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
