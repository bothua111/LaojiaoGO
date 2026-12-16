/**
 * 行业查看页：Laojiao-Hot 的最小界面。
 *
 * 照卡片页的规矩：零脚本、内容全部转义、CSP 只放行自己的样式。
 * 行业之间用链接切换（?industry=<id>），产出互不掺和。
 */
import { createHash } from "node:crypto";

const STYLE = `:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}
body{max-width:44rem;margin:0 auto;padding:32px 16px;overflow-wrap:anywhere}
h1{font-size:1.25rem;margin:0 0 16px}
nav{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 20px}
nav a{border:1px solid GrayText;border-radius:8px;padding:6px 14px;color:CanvasText;text-decoration:none}
nav a.on{background:CanvasText;color:Canvas}
table{border-collapse:collapse;width:100%}
td,th{border-bottom:1px solid color-mix(in srgb,GrayText 40%,transparent);padding:8px 6px;text-align:left;vertical-align:top}
td a{color:CanvasText}
.meta{color:GrayText;font-size:.875rem}
.empty{color:GrayText}`;

const STYLE_SHA = createHash("sha256").update(STYLE).digest("base64");
export const HOT_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    `default-src 'none'; style-src 'sha256-${STYLE_SHA}'; ` +
    "form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
};

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escaped = (words: string) => words.replace(/[&<>"']/g, (char) => ENTITIES[char]);

export type IndustryStat = {
  id: string;
  name: string;
  enabled: boolean;
  count: number;
  sources?: number;
};

export type IndustryRow = { title: string; url: string; score: number; collectedAt: number };

/** 渲染行业页：顶部行业切换，下面是这个行业最近收的资讯。 */
export function hotPage(stats: IndustryStat[], selected: string | null, rows: IndustryRow[]): string {
  const nav = stats
    .map((stat) => {
      const on = stat.id === selected ? ' class="on"' : "";
      const state = stat.enabled ? "" : "（停用）";
      const sources = stat.sources === undefined ? "" : ` · ${stat.sources} 源`;
      return `<a href="/?industry=${escaped(stat.id)}"${on}>${escaped(stat.name)}${sources}${state}</a>`;
    })
    .join("");

  const list = rows.length
    ? `<table><tr><th>标题</th><th>分</th><th>采集时间</th></tr>${rows
        .map((row) => {
          const time = new Date(row.collectedAt).toISOString().slice(0, 16).replace("T", " ");
          return `<tr><td><a href="${escaped(row.url)}" rel="noopener">${escaped(row.title)}</a></td>` +
            `<td>${row.score}</td><td class="meta">${time}</td></tr>`;
        })
        .join("")}</table>`
    : `<p class="empty">这个行业还没有采到资讯。</p>`;

  const current = stats.find((stat) => stat.id === selected);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>Laojiao-Hot</title>` +
    `<style>${STYLE}</style></head><body>` +
    `<h1>Laojiao-Hot${current ? ` · ${escaped(current.name)}` : ""}</h1>` +
    `<nav>${nav}</nav>${list}</body></html>`;
}
