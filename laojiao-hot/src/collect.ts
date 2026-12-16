/**
 * 采集：把信源抓回来变成 Item。
 *
 * 解析函数全是纯函数（字符串进、条目出），fetch 只是薄薄一层外壳——
 * 这样解析逻辑可以离线单测，不用真发请求。
 */
import { createHash } from "node:crypto";
import type { Item, Source } from "./industry.ts";

const FETCH_TIMEOUT_MS = 15_000;

export function hashOf(url: string): string {
  return createHash("sha1").update(url).digest("hex").slice(0, 20);
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { "user-agent": "LaojiaoHot/0.1 (+personal; collects public feeds)" },
  });
  if (!res.ok) throw new Error(`${url} 返回 ${res.status}`);
  return res.text();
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

/** 解析 RSS/Atom 的公共部分：<item> 或 <entry> 块。 */
export function parseFeed(xml: string, sourceId: string, limit?: number): Item[] {
  const blocks = [...xml.matchAll(/<(?:item|entry)[\s\S]*?<\/(?:item|entry)>/g)].map((m) => m[0]);
  const items: Item[] = [];
  for (const block of blocks) {
    const title = tagText(block, "title");
    if (!title) continue;
    const linkTag = /<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/.exec(block)
      ?? /<link\s[^>]*href="([^"]+)"/.exec(block);
    const url = linkTag ? cleanText(linkTag[1]) : null;
    if (!url) continue;
    const summary = tagText(block, "description") ?? tagText(block, "summary") ?? tagText(block, "content") ?? "";
    const dateText = tagText(block, "pubDate") ?? tagText(block, "published") ?? tagText(block, "updated") ?? tagText(block, "date");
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

/** 抓一条信源。网络错误向上抛——采集失败要让人看见，不做静默兜底。 */
export async function fetchSource(source: Source): Promise<Item[]> {
  if (source.kind === "hn") {
    const ids = JSON.parse(await fetchText(new URL("topstories.json", source.url).toString())) as number[];
    const picked = ids.slice(0, source.limit ?? 15);
    const details = await Promise.all(
      picked.map(async (id) => {
        const raw = await fetchText(new URL(`item/${id}.json`, source.url).toString());
        return JSON.parse(raw) as HnStory;
      }),
    );
    const byId: Record<number, HnStory> = {};
    for (const story of details) byId[story.id] = story;
    return parseHnTopStories(picked, byId, source.limit);
  }
  const xml = await fetchText(source.url);
  return parseFeed(xml, source.id, source.limit);
}
