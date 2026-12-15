/**
 * 命令行入口：看状态、看卡片、回答卡片。
 *
 * 照 agent-autoloop 的做法：命令就是几个 HTTP 请求，不另起一套逻辑。
 *
 * 用法：
 *   laojiaogo status              # 看看现在什么情况
 *   laojiaogo cards               # 列出待答的卡片
 *   laojiaogo answer 1 2          # 回答第 1 张卡片，选第 2 项
 *   laojiaogo answer 1 "换个想法"  # 回答第 1 张卡片，写一句
 *   laojiaogo open <卡片链接>      # 打印卡片链接
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { FactLog } from "@laojiaogo/store/factlog.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const DATA_DIR = process.env.LAOJIAOGO_DATA_DIR ?? join(ROOT, ".data");
const API_PORT = Number(process.env.LAOJIAOGO_API_PORT ?? 3101);
const API = process.env.LAOJIAOGO_API ?? `http://127.0.0.1:${API_PORT}`;
const PUBLIC_URL = process.env.LAOJIAOGO_PUBLIC_URL ?? API;
const OWNER_KEY = process.env.LAOJIAOGO_OWNER_KEY ?? "";

async function api(path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  if (OWNER_KEY) headers.authorization = `Bearer ${OWNER_KEY}`;
  return fetch(`${API}${path}`, { ...init, headers });
}

async function showStatus(): Promise<void> {
  const log = new FactLog(join(DATA_DIR, "facts.db"));
  const view = log.view();
  log.close();
  const cards = Object.values(view.cards);
  const open = cards.filter((c) => c.state === "open");
  console.log(`日志序号 ${view.seq}`);
  console.log(`正在跑 ${Object.keys(view.active).length} 轮`);
  console.log(`卡片 ${cards.length} 张，待答 ${open.length} 张`);
  for (const card of open) {
    console.log(`  #${card.id} ${card.title}${card.rule ? `（来自 ${card.rule}）` : ""}`);
  }
}

async function showCards(): Promise<void> {
  const response = await api("/api/cards");
  if (!response.ok) {
    console.error(`拿不到卡片：${response.status}`);
    process.exitCode = 1;
    return;
  }
  const { cards } = (await response.json()) as {
    cards: { id: number; kind: string; state: string; title: string; text: string; options: string[]; link: string }[];
  };
  if (cards.length === 0) {
    console.log("没有卡片。");
    return;
  }
  for (const card of cards) {
    const state = card.state === "open" ? "待答" : card.state === "decided" ? "已答" : "已结案";
    console.log(`#${card.id} [${state}] ${card.title}`);
    if (card.text) console.log(`   ${card.text}`);
    if (card.options.length > 0) {
      card.options.forEach((option, index) => console.log(`   ${index + 1}. ${option}`));
    }
    console.log(`   ${card.link}`);
    console.log();
  }
}

async function answer(id: number, choice: string): Promise<void> {
  const body = /^\d+$/.test(choice) ? { choice: Number(choice) - 1 } : { text: choice };
  const response = await api(`/api/cards/${id}/answer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    console.error(`没答上：${text}`);
    process.exitCode = 1;
    return;
  }
  console.log(text);
}

const [command, ...rest] = process.argv.slice(2);

switch (command) {
  case "status":
    await showStatus();
    break;
  case "cards":
    await showCards();
    break;
  case "answer": {
    const id = Number(rest[0]);
    if (!Number.isInteger(id) || rest.length < 2) {
      console.error("用法：laojiaogo answer <卡片编号> <选项序号|回答内容>");
      process.exitCode = 1;
      break;
    }
    await answer(id, rest[1]);
    break;
  }
  case "open":
    console.log(`${PUBLIC_URL}`);
    break;
  default:
    console.log(`用法：
  laojiaogo status              看看现在什么情况
  laojiaogo cards               列出卡片
  laojiaogo answer <编号> <选项|内容>   回答卡片
  laojiaogo open                打印中台地址`);
}
