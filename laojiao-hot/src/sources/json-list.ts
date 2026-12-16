/**
 * json_list 采集器：从 AIHOT 的 sources/json-list.ts 移植。
 *
 * 保留：路径取值、模板渲染、时间换算、条目过滤、POST/headers。
 * 去掉：Jina Reader、内嵌 HTML 模式（html_json_key / html_window_var）、
 * GitHub token（要的话走环境变量 GITHUB_TOKEN）。
 */
import type { Item, Source } from "../industry.ts";
import { hashOf } from "../collect.ts";
import { fetchListing } from "./fetch.ts";

/** 点分路径取值：数组下标用数字段。 */
export function getPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)];
    else if (typeof cur === "object") cur = (cur as Record<string, unknown>)[seg];
    else return undefined;
  }
  return cur;
}

function firstString(obj: unknown, paths: string[] | undefined): string | null {
  for (const p of paths ?? []) {
    const v = getPath(obj, p);
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  return null;
}

/** "{path}" → 编码后的值，"{raw:path}" → 原值。引用的值缺了整条放弃。 */
export function renderTemplate(template: string, item: unknown): string | null {
  let missing = false;
  const out = template.replace(/\{(raw:)?([^}]+)\}/g, (_m, raw: string | undefined, path: string) => {
    const v = getPath(item, path);
    if (v === undefined || v === null || v === "") {
      missing = true;
      return "";
    }
    return raw ? String(v) : encodeURIComponent(String(v)).replace(/%2F/g, "/");
  });
  return missing ? null : out;
}

/** 纯文本化：去标签、压空白。 */
export function stripTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/** 时间换算：epoch_s / epoch_ms / yyyymmdd / 其余交给 Date.parse。 */
export function toDate(v: unknown, unit: string | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const text = String(v).trim();
  if (unit === "epoch_ms") return Number.isFinite(Number(text)) ? Number(text) : null;
  if (unit === "epoch_s") return Number.isFinite(Number(text)) ? Number(text) * 1000 : null;
  if (unit === "yyyymmdd") {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
    return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}`) || null : null;
  }
  return Date.parse(text) || null;
}

export type JsonListConfig = {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  bodyJson?: unknown;
  itemsPath?: string;
  itemsObjectValues?: boolean;
  titlePaths?: string[];
  urlTemplate?: string;
  urlTemplateFallback?: string;
  summaryPaths?: string[];
  publishedAtPath?: string;
  publishedAtUnit?: string;
  requireBoolean?: { path: string; equals: unknown };
  minNumeric?: { path: string; min: number };
};

/** 抓一个 json_list 信源。 */
export async function fetchJsonList(source: Source, limit?: number): Promise<Item[]> {
  const c = source.config as unknown as JsonListConfig;
  const url = sourceUrlOf(source, c);
  const headers: Record<string, string> = {
    accept: "application/json, text/html;q=0.9",
    ...(c.headers ?? {}),
  };
  if (c.bodyJson) headers["content-type"] = "application/json";
  if (/^https:\/\/api\.github\.com\//.test(url)) {
    const token = process.env.GITHUB_TOKEN;
    if (token) headers.authorization = `Bearer ${token}`;
  }
  const text = await fetchListing(url, {
    method: c.method ?? "GET",
    headers,
    body: c.bodyJson ? JSON.stringify(c.bodyJson) : undefined,
  });
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${source.id}：响应不是 JSON`);
  }
  const itemsPath = c.itemsPath ?? "";
  let items = itemsPath ? getPath(data, itemsPath) : data;
  if (c.itemsObjectValues && items && typeof items === "object" && !Array.isArray(items)) {
    items = Object.values(items);
  }
  if (!Array.isArray(items)) throw new Error(`${source.id}：items 路径 ${itemsPath ?? "(root)"} 不是数组`);

  const out: Item[] = [];
  for (const item of items) {
    if (c.requireBoolean && getPath(item, c.requireBoolean.path) !== c.requireBoolean.equals) continue;
    if (c.minNumeric && !(Number(getPath(item, c.minNumeric.path)) >= Number(c.minNumeric.min))) continue;
    const title = firstString(item, c.titlePaths);
    const linkedUrl = c.urlTemplate ? renderTemplate(c.urlTemplate, item) : null;
    const fallback = c.urlTemplateFallback ? renderTemplate(c.urlTemplateFallback, item) : null;
    const url2 = linkedUrl ?? fallback;
    if (!title || !url2) continue;
    const summary = firstString(item, c.summaryPaths);
    out.push({
      hash: hashOf(url2),
      title: stripTags(title).slice(0, 300),
      url: url2,
      summary: summary ? stripTags(summary).slice(0, 500) : "",
      source: source.id,
      publishedAt: toDate(getPath(item, c.publishedAtPath ?? ""), c.publishedAtUnit),
    });
    if (limit && out.length >= limit) break;
  }
  if (items.length > 0 && out.length === 0 && !c.requireBoolean && !c.minNumeric) {
    throw new Error(`${source.id}：没有映射出条目（检查 titlePaths/urlTemplate）`);
  }
  return out;
}

function sourceUrlOf(source: Source, c: JsonListConfig): string {
  if (source.url) return source.url;
  if (c.url) return c.url;
  throw new Error(`${source.id}：json_list 缺 url`);
}
