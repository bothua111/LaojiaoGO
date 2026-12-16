/**
 * Laojiao-Hot 主进程：定时采集 → 查重 → 打分 → 推送给 Laojiao-Loop。
 *
 * 可独立部署（自己就是一个进程），也可以跟中台一起跑。
 * 行业插件在 industries/ 目录，一个行业一个目录，互不掺和。
 */
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ServerResponse } from "node:http";
import { loadIndustries, type Industry } from "./industry.ts";
import { fetchSource } from "./collect.ts";
import { scoreAll } from "./score.ts";
import { IndustryStore, industryDbPath } from "./store.ts";
import { buildEvent, pushEvent } from "./push.ts";
import { hotPage, HOT_PAGE_HEADERS, type IndustryRow } from "./web.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const INDUSTRIES_DIR = process.env.LAOJIAOGO_HOT_INDUSTRIES_DIR ?? join(ROOT, "industries");
const DATA_DIR = process.env.LAOJIAOGO_HOT_DATA_DIR ?? join(ROOT, "data");
const LOOP_URL = process.env.LAOJIAOGO_HOT_LOOP_URL ?? "http://127.0.0.1:3101";
const LOOP_KEY = process.env.LAOJIAOGO_HOT_LOOP_KEY ?? "";
const PORT = Number(process.env.LAOJIAOGO_HOT_PORT ?? 3201);
const INTERVAL_MS = Number(process.env.LAOJIAOGO_HOT_INTERVAL_MS ?? 1_800_000);

type Loaded = { industry: Industry; prompt: string };
const loaded: Loaded[] = loadIndustries(INDUSTRIES_DIR);
const stores = new Map<string, IndustryStore>();
for (const { industry } of loaded) {
  stores.set(industry.id, new IndustryStore(industryDbPath(DATA_DIR, industry.id)));
}

/** 采一个行业：抓信源 → 查重 → 打分 → 有新的才推。返回这轮推出的条数。 */
async function collectIndustry({ industry, prompt }: Loaded): Promise<number> {
  const store = stores.get(industry.id);
  if (!store) return 0;
  const raw = (await Promise.all(industry.sources.map((source) => fetchSource(source)))).flat();
  const scored = scoreAll(raw, industry.score);
  const fresh = store.filterNew(scored).slice(0, industry.topN);
  if (fresh.length === 0) return 0;

  store.record(fresh, Date.now());
  await pushEvent(LOOP_URL, LOOP_KEY, buildEvent(industry.id, industry.name, prompt, fresh, Date.now()));
  console.log(`[hot] ${industry.id}：抓到 ${raw.length}，新推 ${fresh.length} 条给中台`);
  return fresh.length;
}

/** 采全部启用的行业；一个行业失败不影响别的行业。 */
async function collectAll(): Promise<void> {
  for (const one of loaded.filter(({ industry }) => industry.enabled)) {
    try {
      await collectIndustry(one);
    } catch (error) {
      console.error(`[hot] ${one.industry.id} 采集失败：${error instanceof Error ? error.message : error}`);
    }
  }
}

function respond(res: ServerResponse, status: number, body: string, headers: Record<string, string>): void {
  res.writeHead(status, headers);
  res.end(body);
}

/** 查看页：行业切换 + 最近资讯。 */
function handleGet(url: URL, res: ServerResponse): void {
  const stats = loaded.map(({ industry }) => ({
    id: industry.id,
    name: industry.name,
    enabled: industry.enabled,
    count: stores.get(industry.id)?.count() ?? 0,
  }));
  const selected = url.searchParams.get("industry");
  const current = loaded.find(({ industry }) => industry.id === selected);
  const rows: IndustryRow[] = current
    ? (stores.get(current.industry.id)?.latest(50) ?? [])
    : [];
  respond(res, 200, hotPage(stats, current?.industry.id ?? null, rows), HOT_PAGE_HEADERS);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/industries")) {
    handleGet(url, res);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/health") {
    respond(res, 200, JSON.stringify({ ok: true, industries: loaded.length }), {
      "content-type": "application/json; charset=utf-8",
    });
    return;
  }
  respond(res, 404, "not found", { "content-type": "text/plain; charset=utf-8" });
});

// --once：采一轮就退出（手动跑 / cron 用）。
if (process.argv.includes("--once")) {
  collectAll()
    .then(() => {
      for (const store of stores.values()) store.close();
      process.exit(0);
    })
    .catch((error) => {
      console.error("[hot] 采集失败：", error);
      process.exit(1);
    });
} else {
  server.listen(PORT, () => {
    console.log(`[hot] 行业目录：${INDUSTRIES_DIR}`);
    console.log(`[hot] 数据目录：${DATA_DIR}`);
    console.log(`[hot] 中台地址：${LOOP_URL}`);
    console.log(`[hot] 采集间隔 ${INTERVAL_MS}ms，查看页 http://127.0.0.1:${PORT}/`);
  });
  const timer = setInterval(() => {
    void collectAll().catch((error) => console.error("[hot] 采集失败：", error));
  }, INTERVAL_MS);

  function shutdown(): void {
    clearInterval(timer);
    for (const store of stores.values()) store.close();
    server.close();
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

export { collectAll, collectIndustry };
