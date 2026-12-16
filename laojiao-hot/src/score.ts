/**
 * 评分：行业配置里的关键词权重，命中的累加。
 * 纯函数——同样的条目和配置永远得同样的分。
 */
import type { Item, ScoredItem } from "./industry.ts";
import type { Score } from "./industry.ts";

/** 给一条资讯打分：标题和摘要（小写）里逐个找关键词，命中就加分。 */
export function scoreItem(item: Item, score: Score): number {
  const haystack = `${item.title}\n${item.summary}`.toLowerCase();
  let total = score.base;
  for (const [keyword, weight] of Object.entries(score.keywords)) {
    if (haystack.includes(keyword.toLowerCase())) total += weight;
  }
  return total;
}

/** 打分并按分数从高到低排序。 */
export function scoreAll(items: Item[], score: Score): ScoredItem[] {
  return items
    .map((item) => ({ ...item, score: scoreItem(item, score) }))
    .sort((a, b) => b.score - a.score || a.hash.localeCompare(b.hash));
}
