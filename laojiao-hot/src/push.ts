/**
 * 推送：把一个行业这一轮的新资讯打包成事件，POST 给 Laojiao-Loop。
 *
 * 事件只带资料（条目、行业提示词），派给谁、跑什么工作流由中台的规则/工作流决定。
 */
import type { ScoredItem } from "./industry.ts";

/** 推给中台的事件形状（照 contracts 的 RawEvent）。 */
export type HotEvent = {
  source: "http";
  type: "hot.item.collected";
  subject: string;
  payload: {
    industry: string;
    industryName: string;
    prompt: string;
    items: { title: string; url: string; summary: string; score: number; source: string }[];
  };
};

/** 打包一轮的推送事件。subject 带批次时间戳：中台按它去重，同一批重推只算一次。 */
export function buildEvent(
  industry: string,
  industryName: string,
  prompt: string,
  items: ScoredItem[],
  batchAt: number,
): HotEvent {
  const stamp = new Date(batchAt).toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  return {
    source: "http",
    type: "hot.item.collected",
    subject: `hot/${industry}/${stamp}`,
    payload: {
      industry,
      industryName,
      prompt,
      items: items.map(({ title, url, summary, score, source }) => ({ title, url, summary, score, source })),
    },
  };
}

/** POST 给中台。失败向上抛。 */
export async function pushEvent(loopUrl: string, ownerKey: string, event: HotEvent): Promise<void> {
  const res = await fetch(new URL("/api/events", loopUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(ownerKey ? { authorization: `Bearer ${ownerKey}` } : {}),
    },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`推送到中台失败：${res.status} ${body.slice(0, 200)}`);
  }
}
