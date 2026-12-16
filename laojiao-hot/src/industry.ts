/**
 * 行业插件契约：一个行业 = 一份 industry.json + 一份 prompt.md。
 *
 * 行业之间完全隔离：
 * - 各自的信源、各自的提示词、各自的数据库（data/<id>/items.db）、各自的事件对象。
 * - 增删行业只动 industries/ 目录，代码不认识任何具体行业。
 */
import { z } from "zod";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** 一条信源。kind 决定怎么抓。 */
export const SourceSchema = z
  .object({
    id: z.string().min(1).max(60),
    kind: z.enum(["rss", "hn"]),
    url: z.string().url(),
    /** 最多取几条；省略取全部解析出来的。 */
    limit: z.number().int().min(1).max(50).optional(),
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
    sources: z.array(SourceSchema).min(1).max(20),
    score: ScoreSchema.default({ keywords: {}, base: 0 }),
    /** 一次推送最多带几条资讯。 */
    topN: z.number().int().min(1).max(30).default(10),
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

/** 校验一份行业配置；写错了直接报错，不静默跳过。 */
export function parseIndustry(input: unknown): Industry {
  const result = IndustrySchema.safeParse(input);
  if (!result.success) {
    throw new Error(`行业配置不合规：${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
  }
  return result.data;
}

/**
 * 读一个行业目录：<dir>/industry.json + <dir>/prompt.md。
 * prompt.md 是这个行业的选题/写作提示词，随事件带给 Agent。
 */
export function loadIndustry(dir: string): { industry: Industry; prompt: string } {
  const industry = parseIndustry(JSON.parse(readFileSync(join(dir, "industry.json"), "utf8")));
  const prompt = readFileSync(join(dir, "prompt.md"), "utf8");
  return { industry, prompt };
}

/** 读全部行业目录；坏一个目录就整个报错——配置错误不该被吞掉。 */
export function loadIndustries(root: string): { industry: Industry; prompt: string; dir: string }[] {
  const out: { industry: Industry; prompt: string; dir: string }[] = [];
  for (const entry of readdirSync(root).sort()) {
    const dir = join(root, entry);
    if (!statSync(dir).isDirectory()) continue;
    out.push({ ...loadIndustry(dir), dir });
  }
  return out;
}
