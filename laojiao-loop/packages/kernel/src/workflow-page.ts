/**
 * 工作流页：查看编排、启用停用。
 *
 * 照卡片页的规矩：零脚本、CSP 只放行自己的样式。
 * 启停走表单 POST；改的是本机 workflows/*.json（指令侧配置），不是事实日志。
 */
import { createHash } from "node:crypto";

const STYLE = `:root{color-scheme:light dark;font:16px/1.6 system-ui,sans-serif}
body{max-width:44rem;margin:0 auto;padding:32px 16px;overflow-wrap:anywhere}
h1{font-size:1.25rem;margin:0 0 16px}
h2{font-size:1.05rem;margin:24px 0 8px}
.meta{color:GrayText;font-size:.875rem;margin:0 0 8px}
ol{margin:0 0 8px;padding-left:24px}
form{display:flex;gap:8px;margin:0 0 20px;flex-wrap:wrap}
button,input{font:inherit;min-height:40px;border-radius:8px;border:1px solid GrayText;padding:0 14px;background:Canvas;color:CanvasText}
button{cursor:pointer}
.k{flex:1 1 10rem;min-width:0}
.off{color:GrayText}`;

const STYLE_SHA = createHash("sha256").update(STYLE).digest("base64");
export const WORKFLOW_PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    `default-src 'none'; style-src 'sha256-${STYLE_SHA}'; ` +
    "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escaped = (words: string) => words.replace(/[&<>"']/g, (char) => ENTITIES[char]);

export type WorkflowSummary = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  steps: { id: string; kind: string; to: string }[];
};

/** 渲染工作流页：每条工作流一节，带启停表单。 */
export function workflowPage(workflows: WorkflowSummary[], message: string | null, needsKey: boolean): string {
  const banner = message ? `<p class="meta">${escaped(message)}</p>` : "";
  const keyField = needsKey ? `<input class="k" name="key" placeholder="操作密钥" aria-label="操作密钥">` : "";
  const sections = workflows
    .map((wf) => {
      const steps = wf.steps
        .map((step, i) => `<li><b>${i + 1}. ${escaped(step.id)}</b> <span class="meta">${escaped(step.kind)}→${escaped(step.to)}</span></li>`)
        .join("");
      const state = wf.enabled ? "启用中" : `<span class="off">已停用</span>`;
      const toggle = wf.enabled
        ? `<button name="enabled" value="false">停用</button>`
        : `<button name="enabled" value="true">启用</button>`;
      return `<h2>${escaped(wf.name)} · <span class="${wf.enabled ? "" : "off"}">${state}</span></h2>` +
        `<p class="meta">${escaped(wf.id)} — ${escaped(wf.description)}</p>` +
        `<ol>${steps}</ol>` +
        `<form method="post" action="/api/workflows/${escaped(wf.id)}/enabled">${keyField}${toggle}</form>`;
    })
    .join("");

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><title>工作流</title>` +
    `<style>${STYLE}</style></head><body>` +
    `<h1>工作流</h1>${banner}${sections || `<p class="meta">还没有编排。往 workflows/ 目录放一份 JSON。</p>`}` +
    `</body></html>`;
}
