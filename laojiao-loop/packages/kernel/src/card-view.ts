/**
 * 把内核里的卡片状态转成对外形状。
 *
 * 链接由主密钥派生，所以需要环境；api 与 worker 都用这个函数，
 * 保证看到的卡片长得一样。
 */
import type { CardView } from "@laojiaogo/contracts/card.ts";
import type { CardState_ } from "./card.ts";
import { cardLink, type Environment } from "./credentials.ts";

/** 卡片状态 → 对外视图。 */
export function toCardView(card: CardState_, env: Environment): CardView {
  return {
    id: card.id,
    kind: card.kind,
    state: card.state,
    title: card.title,
    text: card.text,
    options: card.options,
    recommend: card.recommend,
    choice: card.choice,
    answer: card.answer,
    by: card.by,
    result: card.result,
    about: card.about,
    link: cardLink(env, card.id, card.createdAt),
    rule: card.rule,
    run: card.run,
    createdAt: card.createdAt,
    decidedAt: card.decidedAt,
    closedAt: card.closedAt,
  };
}
