/**
 * 卡片页：中台唯一的页面。
 *
 * 一个不跑脚本的表单，给只能发文字的通道用：卡片在自己的链接上打开，
 * 选一个或写一句，提交回来。不需要登录，不需要中台的其它东西。
 *
 * Agent 写的内容全部转义；页面唯一能加载的是它自己的样式。
 */
import { createHash } from "node:crypto";
import type { CardView } from "@laojiaogo/contracts/card.ts";

const STYLE = `:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}
body{max-width:34rem;margin:0 auto;padding:32px 16px;overflow-wrap:anywhere}
h1{font-size:1.25rem;line-height:1.4;margin:0 0 12px}
p{white-space:pre-wrap;margin:0 0 20px}
.from{margin:-8px 0 16px;color:GrayText;font-size:.875rem}
form{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px}
button,input{font:inherit;min-height:44px;border-radius:8px;border:1px solid GrayText;padding:0 16px;\
background:Canvas;color:CanvasText}
button.best{background:CanvasText;color:Canvas;border-color:CanvasText}
input{flex:1 1 12rem;min-width:0}`;

const STYLE_SHA = createHash("sha256").update(STYLE).digest("base64");
const POLICY =
  `default-src 'none'; style-src 'sha256-${STYLE_SHA}'; ` +
  "form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": POLICY,
};

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escaped = (words: string) => words.replace(/[&<>"']/g, (char) => ENTITIES[char]);

const shell = (title: string, content: string) =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escaped(title)}</title>` +
  `<style>${STYLE}</style></head><body>${content}</body></html>`;

/** 渲染卡片页。 */
export function cardPage(card: CardView): string {
  const from = card.rule ? `<p class="from">来源：${escaped(card.rule)}</p>` : "";
  const words = `<h1>${escaped(card.title)}</h1>${from}${card.text ? `<p>${escaped(card.text)}</p>` : ""}`;

  if (card.state === "open") {
    const button = (option: string, index: number) => {
      const best = index === card.recommend ? ' class="best"' : "";
      const focus = index === (card.recommend ?? 0) ? " autofocus" : "";
      return `<button name="choice" value="${index}"${best}${focus}>${escaped(option)}</button>`;
    };
    // 通知可以附一句「我实际怎么处理的」，可空，结案时一起存下来。
    const notice = card.kind === "notice";
    const box = notice
      ? `<input name="text" placeholder="我实际怎么处理的（可不填）" aria-label="处理说明">`
      : `<input name="text" placeholder="别的想法" aria-label="别的想法" required>`;
    const other = `<form method="post">${box}<button>${notice ? "记录并结案" : "发送"}</button></form>`;
    return shell(card.title, `${words}<form method="post">${card.options.map(button).join("")}</form>${other}`);
  }

  const chosen = card.kind === "ask" ? (card.choice !== null ? card.options[card.choice] : card.answer) : null;
  const outcome = [chosen ? `你选了「${chosen}」` : "", card.result ?? ""].filter(Boolean).join("。");
  const settled = card.kind === "notice" && card.answer ? `<p>处理说明：${escaped(card.answer)}</p>` : "";
  return shell(card.title, `${words}${outcome ? `<p>${escaped(outcome)}</p>` : ""}${settled}`);
}
