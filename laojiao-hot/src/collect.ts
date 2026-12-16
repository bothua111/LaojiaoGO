/**
 * 采集：把信源抓回来变成 Item。按 kind 分发到各采集器。
 *
 * 解析函数全是纯函数（字符串进、条目出），fetch 只是薄薄一层外壳——
 * 这样解析逻辑可以离线单测，不用真发请求。
 */
import { createHash } from "node:crypto";
import type { Item, Source } from "./industry.ts";
import { sourceUrl } from "./industry.ts";
import { fetchJsonList } from "./sources/json-list.ts";
import { fetchWebList } from "./sources/web-list.ts";
import { fetchListing } from "./sources/fetch.ts";
import type { FetchOptions } from "./sources/fetch.ts";

export function hashOf(url: string): string {
  return createHash("sha1").update(url).digest("hex").slice(0, 20);
}

/** 去掉 CDATA 包裹和首尾空白，压成一行纯文本。 */
export function cleanText(raw: string): string {
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return withoutCdata.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/** 从一段 XML 里取标签文本；找不到返回 null。 */
function tagText(block: string, tag: string): string | null {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(block);
  return match ? cleanText(match[1]) : null;
}

/** 解析 RSS/Atom/RDF 的公共部分：<item> 或 <entry> 块。 */
export function parseFeed(xml: string, sourceId: string, limit?: number): Item[] {
  const blocks = [...xml.matchAll(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/g)].map((m) => m[0]);
  const items: Item[] = [];
  for (const block of blocks) {
    const title = tagText(block, "title");
    if (!title) continue;
    const linkTag = /<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/.exec(block)
      ?? /<link\s[^>]*href="([^"]+)"/.exec(block);
    const url = linkTag ? cleanText(linkTag[1]) : null;
    if (!url) continue;
    const summary = tagText(block, "description") ?? tagText(block, "summary") ?? tagText(block, "content") ?? "";
    const dateText = tagText(block, "pubDate") ?? tagText(block, "published") ?? tagText(block, "updated") ?? tagText(block, "dc:date") ?? tagText(block, "date");
    const publishedAt = dateText ? Date.parse(dateText) || null : null;
    items.push({
      hash: hashOf(url),
      title: title.slice(0, 300),
      url,
      summary: summary.slice(0, 500),
      source: sourceId,
      publishedAt,
    });
    if (limit && items.length >= limit) break;
  }
  return items;
}

/** Hacker News 首页：topstories.json + 逐条 item 接口。 */
export function parseHnTopStories(storyIds: number[], details: Record<number, HnStory>, limit?: number): Item[] {
  const items: Item[] = [];
  for (const id of storyIds) {
    const story = details[id];
    if (!story?.url || !story.title) continue;
    items.push({
      hash: hashOf(story.url),
      title: story.title.slice(0, 300),
      url: story.url,
      summary: (story.title + (story.score ? `（HN ${story.score} 分）` : "")).slice(0, 500),
      source: "hn",
      publishedAt: story.time ? story.time * 1000 : null,
    });
    if (limit && items.length >= limit) break;
  }
  return items;
}

export type HnStory = { id: number; title?: string; url?: string; score?: number; time?: number };

/** RSS 条件请求的凭据：上游没变就什么都不用拉。 */
export type FeedValidator = { etag: string | null; lastModified: string | null; responseUrl: string };

async function fetchText(url: string, opts: FetchOptions = {}): Promise<string> {
  return fetchListing(url, {
    headers: { accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8", ...opts.headers },
    ...opts,
  });
}

/** 抓一个 RSS 信源；上次存了 ETag/Last-Modified 就做条件请求，304 直接空手而回。 */
export async function fetchRss(
  source: Source,
  validator: FeedValidator | null,
  limit?: number,
): Promise<{ items: Item[]; validator: FeedValidator; notModified: boolean }> {
  const url = sourceUrl(source);
  if (!url) throw new Error(`${source.id}：rss 缺 feedUrl`);
  const headers: Record<string, string> = {};
  if (validator?.etag) headers["if-none-match"] = validator.etag;
  if (validator?.lastModified) headers["if-modified-since"] = validator.lastModified;
  const res = await fetch(url, {
    headers: {
      "user-agent": "LaojiaoHot/0.2 (+personal; collects public feeds)",
      accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8",
      ...headers,
    },
    signal: AbortSignal.timeout(25_000),
    redirect: "follow",
  });
  const nextValidator: FeedValidator = {
    etag: res.headers.get("etag") ?? (res.status === 304 ? validator?.etag ?? null : null),
    lastModified: res.headers.get("last-modified") ?? (res.status === 304 ? validator?.lastModified ?? null : null),
    responseUrl: res.url,
  };
  if (res.status === 304 && validator && validator.responseUrl === res.url && (validator.etag || validator.lastModified)) {
    return { items: [], validator: nextValidator, notModified: true };
  }
  if (!res.ok) throw new Error(`${url} 返回 ${res.status}`);
  const xml = await res.text();
  return { items: parseFeed(xml, source.id, limit), validator: nextValidator, notModified: false };
}

/**
 * 按.kind 分发采集。网络错误向上抛——单源失败由调度记进 source_state，
 * 不影响同行业其它信源。
 */
export async function fetchSource(
  source: Source,
  validator: FeedValidator | null = null,
  limit?: number,
): Promise<{ items: Item[]; validator: FeedValidator | null; notModified: boolean }> {
  switch (source.kind) {
    case "rss":
      return fetchRss(source, validator, limit);
    case "json_list": {
      const items = await fetchJsonList(source, limit);
      return { items, validator: null, notModified: false };
    }
    case "web_list": {
      const items = await fetchWebList(source, limit);
      return { items, validator: null, notModified: false };
    }
    case "hn": {
      const base = sourceUrl(source);
      const ids = JSON.parse(await fetchText(new URL("topstories.json", base).toString())) as number[];
      const picked = ids.slice(0, source.limit ?? 15);
      const details = await Promise.all(
        picked.map(async (id) => {
          const raw = await fetchText(new URL(`item/${id}.json`, base).toString());
          return JSON.parse(raw) as HnStory;
        }),
      );
      const byId: Record<number, HnStory> = {};
      for (const story of details) byId[story.id] = story;
      return {
        items: parseHnTopStories(picked, byId, source.limit),
        validator: null,
        notModified: false,
      };
    }
  }
}
