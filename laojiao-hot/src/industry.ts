/**
 * 行业插件契约：一个行业 = industry.json（+ sources.json 信源清单 + prompt.md）。
 *
 * 行业之间完全隔离：
 * - 各自的信源、各自的提示词、各自的数据库（data/<id>/items.db）、各自的事件对象。
 * - 增删行业只动 industries/ 目录，代码不认识任何具体行业。
 *
 * 信源格式与 AIHOT 兼容（kind：rss / json_list / web_list / hn），
 * config 原样保留 AIHOT 的字段（feedUrl、itemsPath、itemSelector 等），
 * 从 AIHOT 迁过来的 sources.json 不用改写。
 */
import { z } from "zod";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * 一条信源。kind 决定怎么抓：
 * - `rss`：RSS/Atom/RDF 订阅源（config.feedUrl 或 url）
 * - `json_list`：JSON API 列表（AIHOT 的 itemsPath/titlePaths 那套）
 * - `web_list`：网页列表页（通用链接启发式或 selectors）
 * - `hn`：Hacker News 首页
 */
export const SourceSchema = z
  .object({
    id: z.string().min(1).max(60),
    name: z.string().max(120).optional(),
    kind: z.enum(["rss", "json_list", "web_list", "hn"]),
    /** 主地址：rss 取 config.feedUrl，其余取 config.url；写了这个字段就是快捷方式。 */
    url: z.string().min(1).optional(),
    /** 采集器配置，AIHOT 原样照搬。 */
    config: z.record(z.string(), z.unknown()).default({}),
    /** 这条信源自己的采集间隔（分钟）；省略用行业的全局间隔。 */
    intervalMinutes: z.number().int().min(1).max(1440).optional(),
    /** 最多取几条；省略取全部解析出来的。 */
    limit: z.number().int().min(1).max(50).optional(),
    enabled: z.boolean().default(true),
  })
  .strict();

/** 行业评分：关键词权重，命中的累加。 */
export const ScoreSchema = z
  .object({
    /** 关键词 → 加分；小写匹配。 */
    keywords: z.record(z.string(), z.number()).default({}),
    /** 没命中任何关键词时的基础分。 */
    base: z.number().default(0),
  })
  .strict();

export const IndustrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/).max(40),
    name: z.string().min(1).max(60),
    enabled: z.boolean().default(true),
    /** 信源直接写在 industry.json 里（小行业）；大行业用 sourcesFile。 */
    sources: z.array(SourceSchema).max(200).default([]),
    /** 行业目录下的信源清单文件（AIHOT 迁移来的就是它）。 */
    sourcesFile: z.string().max(120).optional(),
    score: ScoreSchema.default({ keywords: {}, base: 0 }),
    /** 一次推送最多带几条资讯。 */
    topN: z.number().int().min(1).max(30).default(10),
    /** 没有单源间隔时的默认采集间隔（分钟）。 */
    intervalMinutes: z.number().int().min(1).max(1440).default(60),
  })
  .strict();

export type Source = z.infer<typeof SourceSchema>;
export type Score = z.infer<typeof ScoreSchema>;
export type Industry = z.infer<typeof IndustrySchema>;

/** 一条采集到的资讯。 */
export type Item = {
  /** 稳定标识：url 的 sha1，去重靠它。 */
  hash: string;
  title: string;
  url: string;
  summary: string;
  source: string;
  publishedAt: number | null;
};

/** 采集结果：条目带上算好的分。 */
export type ScoredItem = Item & { score: number };

/** 信源的主地址：url 快捷方式优先，其余按 kind 取惯用字段。 */
export function sourceUrl(source: Source): string {
  if (source.url) return source.url;
  const config = source.config as Record<string, unknown>;
  return String(config.feedUrl ?? config.url ?? "");
}

/** 校验一份行业配置；写错了直接报错，不静默跳过。 */
export function parseIndustry(input: unknown): Industry {
  const result = IndustrySchema.safeParse(input);
  if (!result.success) {
    throw new Error(`行业配置不合规：${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
  }
  return result.data;
}

/** 校验一条信源。 */
export function parseSource(input: unknown): Source {
  const result = SourceSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`信源不合规：${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
  }
  return result.data;
}

/** 读一个信源清单文件（AIHOT 的 sources.json：{ sources: [...] } 或裸数组）。 */
function readSourcesFile(file: string): Source[] {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const list = Array.isArray(parsed) ? parsed : (parsed as { sources?: unknown[] }).sources;
  if (!Array.isArray(list)) throw new Error(`信源清单里没有 sources 数组：${file}`);
  return list.map(parseSource);
}

/**
 * 装配一个行业：industry.json + 信源清单（内联或文件）+ prompt.md。
 * 信源重复 id 直接报错——同一份清单里 id 是唯一键。
 */
export function loadIndustry(dir: string): { industry: Industry; sources: Source[]; prompt: string } {
  const industry = parseIndustry(JSON.parse(readFileSync(join(dir, "industry.json"), "utf8")));
  const inline = industry.sources;
  const fromFile = industry.sourcesFile
    ? readSourcesFile(join(dir, industry.sourcesFile))
    : existsSync(join(dir, "sources.json"))
      ? readSourcesFile(join(dir, "sources.json"))
      : [];
  const sources = [...inline, ...fromFile];
  const seen = new Set<string>();
  for (const source of sources) {
    if (seen.has(source.id)) throw new Error(`信源 id 重复：${source.id}（行业 ${industry.id}）`);
    seen.add(source.id);
  }
  const prompt = readFileSync(join(dir, "prompt.md"), "utf8");
  return { industry, sources, prompt };
}

/** 读全部行业目录；坏一个目录就整个报错——配置错误不该被吞掉。 */
export function loadIndustries(root: string): { industry: Industry; sources: Source[]; prompt: string; dir: string }[] {
  const out: { industry: Industry; sources: Source[]; prompt: string; dir: string }[] = [];
  for (const entry of readdirSync(root).sort()) {
    const dir = join(root, entry);
    if (!statSync(dir).isDirectory()) continue;
    out.push({ ...loadIndustry(dir), dir });
  }
  return out;
}
