/**
 * 卡片契约：Agent 需要人拍板时，交回执带 ask；只是告知交 notice。
 *
 * 卡片是「给你看的东西」：带选项的是提问，你选了就是一条新事件；不带选项的是通知。
 * Agent 不需要装任何东西、不需要连中台，只要在最后一条回复里附一个代码块。
 */
import { z } from "zod";

/** 提问：带选项，等你选一个。 */
export const AskSchema = z
  .object({
    title: z.string().min(1).max(120),
    text: z.string().max(4000).default(""),
    /** 选项文字；留空表示只能自由回答。 */
    options: z.array(z.string().min(1).max(200)).max(10).default([]),
    /** 推荐哪个选项（0 起的下标）；null 表示不推荐。 */
    recommend: z.number().int().min(0).nullable().default(null),
    /** 留给接着干的那一轮的说明。 */
    about: z.string().max(2000).default(""),
    /** 这件事的固定名字：同一个 key 的卡片还开着就不再发。 */
    key: z.string().min(1).max(120).optional(),
  })
  .strict();

/** 通知：只是告知。fyi 为 true 时创建即结案，没有按钮。 */
export const NoticeSchema = z
  .object({
    title: z.string().min(1).max(120),
    text: z.string().max(4000).default(""),
    key: z.string().min(1).max(120).optional(),
    fyi: z.boolean().default(false),
  })
  .strict();

/** 结案：把之前某张卡片标为已解决。 */
export const ResolveSchema = z
  .object({
    card: z.number().int().min(1),
    reason: z.string().max(2000).default(""),
  })
  .strict();

/** Agent 交回的回执。 */
export const ReceiptSchema = z
  .object({
    ask: z.array(AskSchema).default([]),
    notice: z.array(NoticeSchema).default([]),
    resolve: z.array(ResolveSchema).default([]),
  })
  .strict();

export type Ask = z.infer<typeof AskSchema>;
export type Notice = z.infer<typeof NoticeSchema>;
export type Resolve = z.infer<typeof ResolveSchema>;
export type Receipt = z.infer<typeof ReceiptSchema>;

/** 卡片状态：open 待回答，decided 已选定，closed 已结案。 */
export type CardState = "open" | "decided" | "closed";

/** 卡片种类：ask 提问，notice 通知。 */
export type CardKind = "ask" | "notice";

/** 一张卡片的对外形状。 */
export type CardView = {
  id: number;
  kind: CardKind;
  state: CardState;
  title: string;
  text: string;
  options: string[];
  recommend: number | null;
  choice: number | null;
  answer: string | null;
  by: string | null;
  result: string | null;
  about: string;
  /** 卡片链接；由主密钥派生，不落库。 */
  link: string | null;
  rule: string | null;
  run: number | null;
  createdAt: number;
  decidedAt: number | null;
  closedAt: number | null;
};

/** 解析 Agent 最后一条回复里的回执块。
 *
 * 格式（照 agent-autoloop）：
 * ```
 * 第一行一句话结论。
 *
 * ```agent-autoloop
 * { "ask": [ … ] }
 * ```
 * ```
 * 没有代码块、或者块里的 JSON 不合规则，都当成「没有回执」——
 * 不因为回执写错就重做已经完成的业务。
 */
export function parseReceipt(output: string): { receipt: Receipt | null; summary: string } {
  const lines = output.split("\n");
  const summary = lines[0]?.trim() ?? "";

  const fenced = /```agent-autoloop\s*\n([\s\S]*?)```/.exec(output);
  const body = fenced?.[1] ?? fencedFallback(output);
  if (!body) return { receipt: null, summary };

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { receipt: null, summary };
  }
  const result = ReceiptSchema.safeParse(parsed);
  if (!result.success) return { receipt: null, summary };
  return { receipt: result.data, summary };
}

/** 最后一个 json 代码块里只有回执字段时，也当回执（标错了代码块语言）。 */
function fencedFallback(output: string): string | null {
  const blocks = [...output.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  const last = blocks[blocks.length - 1]?.[1];
  if (!last) return null;
  return /"(ask|notice|resolve)"\s*:/.test(last) ? last : null;
}
