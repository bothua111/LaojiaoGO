/**
 * Laojiao-Hot：feed 解析、评分、打包、行业库、查看页。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanText, hashOf, parseFeed, parseHnTopStories, type HnStory } from "@laojiao/hot/collect.ts";
import { loadIndustries, parseIndustry, type Score } from "@laojiao/hot/industry.ts";
import { scoreAll, scoreItem } from "@laojiao/hot/score.ts";
import { buildEvent } from "@laojiao/hot/push.ts";
import { IndustryStore, industryDbPath } from "@laojiao/hot/store.ts";
import { HOT_PAGE_HEADERS, hotPage } from "@laojiao/hot/web.ts";

test("cleanText：去掉 CDATA、标签与多余空白", () => {
  assert.equal(cleanText("<![CDATA[<b>机器之心</b>]]>  发布…"), "机器之心 发布…");
});

test("hashOf：同一 url 稳定，不同 url 不同", () => {
  assert.equal(hashOf("https://a.example/x"), hashOf("https://a.example/x"));
  assert.notEqual(hashOf("https://a.example/x"), hashOf("https://a.example/y"));
});

test("parseFeed：RSS 条目变成 Item，标题缺失或没链接的跳过", () => {
  const xml = `<?xml version="1.0"?><rss><channel>
    <item><title><![CDATA[新模型发布]]></title><link>https://a.example/1</link>
      <description>这是一个 <b>大模型</b> 发布会</description><pubDate>Tue, 15 Dec 2026 08:00:00 GMT</pubDate></item>
    <item><link>https://a.example/2</link></item>
    <item><title>没有链接的一条</title></item>
  </channel></rss>`;
  const items = parseFeed(xml, "src");
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "新模型发布");
  assert.equal(items[0].url, "https://a.example/1");
  assert.equal(items[0].summary, "这是一个 大模型 发布会");
  assert.equal(items[0].publishedAt, Date.parse("Tue, 15 Dec 2026 08:00:00 GMT"));
  assert.equal(items[0].hash, hashOf("https://a.example/1"));
});

test("parseFeed：limit 生效", () => {
  const xml = `<rss><channel>${Array.from({ length: 5 }, (_, i) => `<item><title>t${i}</title><link>https://a.example/${i}</link></item>`).join("")}</channel></rss>`;
  assert.equal(parseFeed(xml, "src", 3).length, 3);
});

test("HN：按详情拼条目，缺 url 的跳过", () => {
  const details: Record<number, HnStory> = {
    1: { id: 1, title: "Agent framework", url: "https://b.example/1", score: 120, time: 1765000000 },
    2: { id: 2, title: "无链接讨论" },
  };
  const items = parseHnTopStories([1, 2], details);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, "https://b.example/1");
  assert.ok(items[0].summary.includes("120"));
});

const score: Score = { keywords: { "大模型": 3, agent: 2 }, base: 1 };

test("评分：命中累加，按分数排序", () => {
  const item = (title: string, summary = ""): Parameters<typeof scoreItem>[0] => ({
    hash: hashOf(title),
    title,
    url: `https://x.example/${hashOf(title)}`,
    summary,
    source: "s",
    publishedAt: null,
  });
  assert.equal(scoreItem(item("新 Agent 框架"), score), 3); // base 1 + agent 2
  assert.equal(scoreItem(item("大模型与 Agent"), score), 6);
  const ranked = scoreAll([item("普通消息"), item("大模型周报", "关于 agent")], score);
  assert.equal(ranked[0].title, "大模型周报");
  assert.equal(ranked[0].score, 6); // base 1 + 大模型 3 + agent 2
});

test("buildEvent：事件只带资料，subject 带批次时间戳", () => {
  const event = buildEvent(
    "ai",
    "AI 行业",
    "# 提示词",
    [{ hash: "h", title: "t", url: "u", summary: "s", source: "rss", publishedAt: null, score: 4 }],
    Date.parse("2026-12-16T12:00:00Z"),
  );
  assert.equal(event.source, "http");
  assert.equal(event.type, "hot.item.collected");
  assert.equal(event.subject, "hot/ai/20261216120000");
  assert.deepEqual(event.payload.industry, "ai");
  assert.deepEqual(event.payload.items, [{ title: "t", url: "u", summary: "s", score: 4, source: "rss" }]);
});

test("行业库：查重与记录", () => {
  const dir = mkdtempSync(join(tmpdir(), "hot-"));
  try {
    const store = new IndustryStore(industryDbPath(dir, "ai"));
    const items = scoreAll(
      [
        { hash: "aaa", title: "一条", url: "https://x.example/1", summary: "", source: "s", publishedAt: null },
        { hash: "bbb", title: "两条", url: "https://x.example/2", summary: "", source: "s", publishedAt: null },
      ],
      score,
    );
    assert.equal(store.filterNew(items).length, 2);
    store.record(items, 1000);
    store.record(items, 2000); // 重复记录不影响
    assert.equal(store.count(), 2);
    assert.equal(store.filterNew(items).length, 0);
    assert.equal(store.latest(10)[0].title, "一条");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("行业插件：加载与校验", () => {
  const bad = { ...{ id: "x", name: "x", sources: [] }, sources: [] };
  assert.throws(() => parseIndustry(bad), /sources/);
});

test("行业插件：真实目录可加载（industries/ai）", () => {
  const root = join(tmpdir(), "industries-fixture");
  mkdirSync(join(root, "ai"), { recursive: true });
  try {
    writeFileSync(
      join(root, "ai", "industry.json"),
      JSON.stringify({
        id: "ai",
        name: "AI 行业",
        sources: [{ id: "s", kind: "rss", url: "https://x.example/rss" }],
        score: { keywords: { "大模型": 3 }, base: 0 },
      }),
      "utf8",
    );
    writeFileSync(join(root, "ai", "prompt.md"), "# AI 行业提示词\n\n选题要求。", "utf8");
    const loaded = loadIndustries(root);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].industry.id, "ai");
    assert.ok(loaded[0].prompt.includes("选题要求"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("查看页：内容转义，行业切换链接，CSP 严格", () => {
  const stats = [{ id: "ai", name: "AI 行业", enabled: true, count: 2 }];
  const html = hotPage(stats, "ai", [
    { title: "<script>alert(1)</script>", url: "https://x.example/1\"onmouseover=\"", score: 3, collectedAt: 1700000000000 },
  ]);
  assert.ok(!html.includes("<script>alert"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes(`href="/?industry=ai"`));
  assert.ok(HOT_PAGE_HEADERS["content-security-policy"].startsWith("default-src 'none'"));
});
