/**
 * 卡片在事实日志里的形状，以及从事实重建卡片视图。
 *
 * 卡片跟轮次一样是事实：Agent 交回执产生 card.opened，收到回答产生 card.decided。
 * 状态因此可以从日志重放重建，跟其它业务数据一个道理。
 */
import type { CardKind, CardState } from "@laojiaogo/contracts/card.ts";

/** 卡片事实。 */
export type CardFact =
  | {
      kind: "card.opened";
      seq: number;
      at: number;
      card: number;
      cardKind: CardKind;
      title: string;
      text: string;
      options: string[];
      recommend: number | null;
      about: string;
      key: string | null;
      /** fyi 通知创建即结案。 */
      fyi: boolean;
      rule: string | null;
      run: number | null;
      /** 提问那一轮的会话；回答后要接回它。 */
      session: string | null;
    }
  | {
      kind: "card.decided";
      seq: number;
      at: number;
      card: number;
      choice: number | null;
      answer: string | null;
      by: string | null;
    }
  | {
      kind: "card.closed";
      seq: number;
      at: number;
      card: number;
      reason: string;
    };

/** 一张卡片的当前状态。 */
export type CardState_ = {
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
  key: string | null;
  fyi: boolean;
  rule: string | null;
  run: number | null;
  /** 提问那一轮的会话；回答后要接回它。 */
  session: string | null;
  createdAt: number;
  decidedAt: number | null;
  closedAt: number | null;
};

/** 从卡片事实重建出卡片表。 */
export function cardsFromFacts(facts: readonly CardFact[]): Map<number, CardState_> {
  const cards = new Map<number, CardState_>();
  for (const fact of facts) {
    if (fact.kind === "card.opened") {
      cards.set(fact.card, {
        id: fact.card,
        kind: fact.cardKind,
        state: fact.fyi ? "closed" : "open",
        title: fact.title,
        text: fact.text,
        options: fact.options,
        recommend: fact.recommend,
        choice: null,
        answer: null,
        by: null,
        result: null,
        about: fact.about,
        key: fact.key,
        fyi: fact.fyi,
        rule: fact.rule,
        run: fact.run,
        session: fact.session,
        createdAt: fact.at,
        decidedAt: null,
        closedAt: fact.fyi ? fact.at : null,
      });
      continue;
    }
    const card = cards.get(fact.card);
    if (!card) continue;
    if (fact.kind === "card.decided") {
      card.state = "decided";
      card.choice = fact.choice;
      card.answer = fact.answer;
      card.by = fact.by;
      card.decidedAt = fact.at;
    } else {
      card.state = "closed";
      card.result = fact.reason;
      card.closedAt = fact.at;
    }
  }
  return cards;
}
