/**
 * Laojiao-Hot：feed 解析、评分、打包、行业库、查看页。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanText, hashOf, parseFeed, parseHnTopStories, type HnStory } from "@laojiao/hot/collect.ts";
import { loadIndustries, parseIndustry, parseSource, type Score } from "@laojiao/hot/industry.ts";
import { getPath, renderTemplate, toDate } from "@laojiao/hot/sources/json-list.ts";
import { absolute, allowed, listingItself, navigationLink, fromHtml } from "@laojiao/hot/sources/web-list.ts";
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

test("行业插件：配置校验", () => {
  assert.throws(() => parseIndustry({ id: "X", name: "x", sources: [] }), /id/);
  assert.throws(() => parseSource({ id: "x", kind: "twitter", url: "https://x.example" }), /kind/);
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

// ---------- json_list（AIHOT 移植） ----------

test("getPath：点分路径 + 数组下标", () => {
  const data = { data: [{ article_info: { title: "掘金" } }] };
  assert.equal(getPath(data, "data.0.article_info.title"), "掘金");
  assert.equal(getPath(data, "data.9.x"), undefined);
  assert.equal(getPath(null, "a"), undefined);
});

test("renderTemplate：编码与 raw", () => {
  // AIHOT 的行为：路径斜杠不编码（%2F 还原成 /）
  assert.equal(renderTemplate("https://juejin.cn/post/{article_id}", { article_id: "7/a" }), "https://juejin.cn/post/7/a");
  assert.equal(renderTemplate("{raw:html_url}", { html_url: "https://x.example/a b" }), "https://x.example/a b");
  assert.equal(renderTemplate("{missing}", {}), null);
});

test("toDate：epoch_s / epoch_ms / yyyymmdd / ISO", () => {
  assert.equal(toDate(1700000000, "epoch_s"), 1700000000000);
  assert.equal(toDate("1700000000000", "epoch_ms"), 1700000000000);
  assert.equal(toDate("20261216", "yyyymmdd"), Date.parse("2026-12-16"));
  assert.equal(toDate("2026-12-16T00:00:00Z", undefined), Date.parse("2026-12-16T00:00:00Z"));
  assert.equal(toDate("garbage", undefined), null);
  assert.equal(toDate(null, undefined), null);
});

test("json_list 源配置解析", () => {
  const source = parseSource({
    id: "json-juejin-ai",
    kind: "json_list",
    config: {
      url: "https://api.juejin.cn/recommend_api/v1/article/recommend_cate_feed",
      method: "POST",
      bodyJson: { limit: 20, cate_id: "6809637769959178254" },
      itemsPath: "data",
      titlePaths: ["article_info.title"],
      urlTemplate: "https://juejin.cn/post/{article_id}",
      summaryPaths: ["article_info.brief_content"],
      publishedAtPath: "article_info.ctime",
      publishedAtUnit: "epoch_s",
    },
  });
  assert.equal(source.kind, "json_list");
});

// ---------- web_list（AIHOT 移植） ----------

const listing = "https://sakana.ai/blog";

test("web_list：链接归一与导航剔除", () => {
  assert.equal(absolute("/blog/a", listing), "https://sakana.ai/blog/a");
  assert.equal(absolute("javascript:void(0)", listing), null);
  assert.ok(listingItself("https://sakana.ai/blog?page=2", listing));
  assert.ok(!listingItself("https://sakana.ai/blog/post-1", listing));
  assert.ok(navigationLink("https://sakana.ai/blog/tag/llm", listing));
  assert.ok(navigationLink("https://sakana.ai/blog/2025/", listing));
  assert.ok(!navigationLink("https://sakana.ai/blog/new-model", listing));
});

test("web_list：URL 前缀黑白名单", () => {
  const config = { allowUrlPrefixes: ["https://x.example/blog/"], denyUrlPrefixes: ["https://x.example/blog/private"] };
  assert.ok(allowed("https://x.example/blog/a", config));
  assert.ok(!allowed("https://x.example/blog/private/a", config));
  assert.ok(!allowed("https://y.example/other", config));
  assert.ok(allowed("https://y.example/other", {}));
});

test("fromHtml：通用启发式 + selectors + 日期", () => {
  const html = `<html><body>
    <nav><a href="https://sakana.ai/blog/tag/ai">标签页</a></nav>
    <article>
      <h2><a href="/blog/alpha-cpu">Alpha CPU 论文发表</a></h2>
      <time datetime="2026-12-01T00:00:00Z"></time>
    </article>
    <article>
      <h2><a href="/blog/beta-llm">Beta LLM 开源</a></h2>
      <time datetime="2026-12-10T00:00:00Z"></time>
    </article>
    <a href="/contact">联系我们页</a>
  </body></html>`;
  const source = parseSource({ id: "web-sakana", kind: "web_list", config: { url: listing, itemSelector: "article", titleSelector: "h2", publishedAtSelector: "time" } });
  const items = fromHtml(html, listing, source);
  assert.equal(items.length, 2);
  assert.equal(items[0]!.url, "https://sakana.ai/blog/alpha-cpu");
  assert.equal(items[0]!.publishedAt, Date.parse("2026-12-01T00:00:00Z"));
  assert.ok(items[0]!.hash.length > 0);
});

test("fromHtml：无 selectors 时全页 a[href]，剔除导航与列表自身", () => {
  const html = `<html><body>
    <a href="https://sakana.ai/blog">首页</a>
    <a href="https://sakana.ai/blog/generic-post-abc">一篇普通文章的标题</a>
    <a href="https://sakana.ai/blog/page/2">下一页</a>
  </body></html>`;
  const source = parseSource({ id: "web-generic", kind: "web_list", config: { url: listing } });
  const items = fromHtml(html, listing, source);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.url, "https://sakana.ai/blog/generic-post-abc");
});

// ---------- 按源调度（AIHOT interval + 退避） ----------

test("source_state：到期判断、失败退避、条件请求游标", () => {
  const dir = mkdtempSync(join(tmpdir(), "sched-"));
  try {
    const store = new IndustryStore(join(dir, "ai", "items.db"));
    assert.ok(store.sourceDue("s1", 60_000, 1000), "没采过的立即到期");

    const validator = { etag: "W/\"x\"", lastModified: "Tue, 15 Dec 2026", responseUrl: "https://x.example/rss" };
    store.recordSourceOk("s1", validator, 1000);
    assert.ok(!store.sourceDue("s1", 60_000, 60_999), "间隔没到不采");
    assert.ok(store.sourceDue("s1", 60_000, 61_000), "间隔到了就采");
    const state = store.sourceState("s1")!;
    assert.equal(state.failCount, 0);
    assert.equal(state.cursor?.etag, "W/\"x\"");

    store.recordSourceFail("s1", 2000);
    store.recordSourceFail("s1", 3000);
    const failed = store.sourceState("s1")!;
    assert.equal(failed.failCount, 2);
    // 失败 2 次 → 4 倍退避：最后一次尝试在 3000，要等 4 分钟（240s）
    assert.ok(!store.sourceDue("s1", 60_000, 3000 + 60_000 * 4 - 1));
    assert.ok(store.sourceDue("s1", 60_000, 3000 + 60_000 * 4));

    store.recordSourceOk("s1", validator, 4000);
    assert.equal(store.sourceState("s1")!.failCount, 0, "成功清零退避");
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄释放有延迟，清理失败不碍事 */ }
  }
});

test("importKnown：AIHOT 历史文章灌进去重库", () => {
  const dir = mkdtempSync(join(tmpdir(), "import-"));
  try {
    const store = new IndustryStore(join(dir, "ai", "items.db"));
    store.importKnown([
      { hash: "k1", title: "旧文一", url: "https://old.example/1", publishedAt: 1700000000000, collectedAt: 1700000000000 },
      { hash: "k2", title: "旧文二", url: "https://old.example/2", publishedAt: null, collectedAt: 1700000000000 },
    ]);
    store.importKnown([{ hash: "k1", title: "旧文一", url: "https://old.example/1", publishedAt: 1700000000000, collectedAt: 1700000000000 }]);
    assert.equal(store.count(), 2);
    assert.equal(store.filterNew([{ hash: "k1", title: "旧文一", url: "https://old.example/1", summary: "", source: "s", publishedAt: null, score: 9 }]).length, 0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadIndustry：sources.json 文件清单 + 重复 id 报错", () => {
  const root = join(tmpdir(), "industries-sources-file");
  mkdirSync(join(root, "ai"), { recursive: true });
  try {
    writeFileSync(
      join(root, "ai", "industry.json"),
      JSON.stringify({ id: "ai", name: "AI 行业", score: { keywords: {}, base: 0 } }),
      "utf8",
    );
    writeFileSync(
      join(root, "ai", "sources.json"),
      JSON.stringify({ sources: [{ id: "rss-one", kind: "rss", config: { feedUrl: "https://x.example/rss" }, intervalMinutes: 120, enabled: false }] }),
      "utf8",
    );
    writeFileSync(join(root, "ai", "prompt.md"), "# 提示词", "utf8");
    const loaded = loadIndustries(root);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.sources.length, 1);
    assert.equal(loaded[0]!.sources[0]!.enabled, false, "AIHOT 迁来的停用状态要保留");
    assert.equal(loaded[0]!.sources[0]!.intervalMinutes, 120);

    // 重复 id 直接报错
    const bad = JSON.parse(JSON.stringify(loaded[0]!.sources[0]!)) as Record<string, unknown>;
    writeFileSync(join(root, "ai", "industry.json"), JSON.stringify({ id: "ai", name: "AI 行业", sources: [bad] }), "utf8");
    assert.throws(() => loadIndustries(root), /重复/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
