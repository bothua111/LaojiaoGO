/**
 * web_list 采集器：从 AIHOT 的 sources/web-list.ts 移植通用 HTML 路径。
 *
 * 保留：通用 `a[href]` 启发式、selectors 配置、URL 前缀过滤、导航链接剔除、
 *       日期元素读取（datetime/content/title 属性 + ISO 文本）。
 * 去掉：Jina Reader、changelog 专用适配器、mimo 首页适配、详情页正文抽取。
 *       （本机 139 条启用信源实测全部落在通用路径，无降级。）
 */
import * as cheerio from "cheerio";
import type { Item, Source } from "../industry.ts";
import { hashOf } from "../collect.ts";
import { fetchListing } from "./fetch.ts";
import { stripTags } from "./json-list.ts";

export type WebListConfig = {
  url?: string;
  baseUrl?: string;
  itemSelector?: string;
  linkSelector?: string;
  titleSelector?: string;
  publishedAtSelector?: string;
  publishedAtRegex?: string;
  publishedAtUtcOffset?: string;
  allowUrlPrefixes?: string[];
  denyUrlPrefixes?: string[];
};

/** 查询串里翻页/筛选用的键：别的键多半指向一篇具体文章（WordPress /?p=123）。 */
const LISTING_PARAMS = /^(page|paged|cat|category|categories|tag|tags|label|labels|author|authors)$/i;

/** 相对地址变绝对 http(s) 地址；https 列表页上的同站 http 链接升级成 https。 */
export function absolute(href: string | undefined, base: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const b = new URL(base);
    if (u.protocol === "http:" && b.protocol === "https:" && u.host === b.host) u.protocol = "https:";
    return u.toString();
  } catch {
    return null;
  }
}

/** 前缀规则忽略协议（http 站的链接按 https 比对）。 */
const overHttps = (url: string) => url.replace(/^http:\/\//i, "https://");

/** URL 前缀白/黑名单：黑名单命中或白名单不命中都不要。 */
export function allowed(url: string, config: WebListConfig): boolean {
  const allow = (config.allowUrlPrefixes ?? []).map(overHttps);
  const deny = (config.denyUrlPrefixes ?? []).map(overHttps);
  const target = overHttps(url);
  if (deny.some((p) => target.startsWith(p))) return false;
  return allow.length === 0 || allow.some((p) => target.startsWith(p));
}

/** 链接回列表页自己（去掉翻页参数后同地址）。 */
export function listingItself(url: string, listing: string): boolean {
  const bare = (s: string) => {
    const x = new URL(s);
    const query = new URL(s).searchParams;
    for (const key of [...query.keys()]) if (LISTING_PARAMS.test(key)) query.delete(key);
    return `${x.host}${x.pathname.replace(/\/$/, "")}?${query}`;
  };
  return bare(url) === bare(listing);
}

/** 列表页上链接着但不是文章的东西：登录、分类、作者、分页、年份归档。 */
export function navigationLink(url: string, listing: string): boolean {
  if (listingItself(url, listing)) return true;
  const u = new URL(url);
  return (
    /\/(label|labels|tag|tags|category|categories|author|authors|page)(\/|$)/i.test(u.pathname) ||
    /\/(19|20)\d{2}(\/\d{1,2})?\/?$/.test(u.pathname)
  );
}

/** 一个日期元素：datetime/content/title 属性与文本，能被 Date.parse 认出来的才算。 */
export function elementDate(el: { attr(name: string): string | undefined; text(): string }): number | null {
  for (const value of [el.attr("datetime"), el.attr("content"), el.attr("title"), el.text()]) {
    if (!value) continue;
    const t = Date.parse(value.trim());
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/** 纯文本化标题：去标签、压空白。 */
const clean = (words: string) => collapseWhitespace(words);

function collapseWhitespace(words: string): string {
  return words.replace(/\s+/g, " ").trim();
}

/** 通用 HTML 解析：有 selectors 走 selectors，没有就全页找 a[href]。 */
export function fromHtml(html: string, base: string, source: Source, limit?: number): Item[] {
  const c = (source.config ?? {}) as unknown as WebListConfig;
  const $ = cheerio.load(html);
  const out: Item[] = [];
  const seen = new Set<string>();
  const listing = c.url ?? base;
  const nodes = c.itemSelector ? $(c.itemSelector).toArray() : $("a[href]").toArray();
  for (const node of nodes) {
    const el = $(node);
    const linkEl = c.linkSelector
      ? el.is(c.linkSelector) ? el : el.find(c.linkSelector).first()
      : el.is("a") ? el : el.find("a[href]").first();
    const url = absolute(linkEl.attr("href"), base);
    if (!url || seen.has(url) || !allowed(url, c)) continue;
    if (listingItself(url, listing) || navigationLink(url, listing)) continue;
    const titleEl = c.titleSelector
      ? el.is(c.titleSelector) ? el : el.find(c.titleSelector).first()
      : linkEl;
    const title = clean(titleEl.text() || linkEl.attr("title") || "");
    if (!title || title.length < 6) continue;
    let publishedAt: number | null = null;
    if (c.publishedAtSelector) {
      publishedAt = elementDate(el.find(c.publishedAtSelector).first());
    }
    if (publishedAt === null && c.publishedAtRegex) {
      const m = new RegExp(c.publishedAtRegex).exec($.html(el));
      if (m?.[1]) publishedAt = Date.parse(m[1]) || null;
    }
    seen.add(url);
    out.push({
      hash: hashOf(url),
      title: stripTags(title).slice(0, 300),
      url,
      summary: "",
      source: source.id,
      publishedAt,
    });
    if (limit && out.length >= limit) break;
  }
  return out;
}

/** 抓一个 web_list 信源。 */
export async function fetchWebList(source: Source, limit?: number): Promise<Item[]> {
  const c = (source.config ?? {}) as unknown as WebListConfig;
  const url = source.url ?? c.url;
  if (!url) throw new Error(`${source.id}：web_list 缺 url`);
  const html = await fetchListing(url, {
    headers: { accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8" },
  });
  const base = c.baseUrl ?? url;
  const items = fromHtml(html, base, source, limit);
  if (items.length === 0) throw new Error(`${source.id}：列表页没解析出条目`);
  return items;
}
