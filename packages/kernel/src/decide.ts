/**
 * 内核决策：`decide` 只产生事实，不产生副作用。
 *
 * 纯函数约束（照 agent-autoloop 的「内核只收、只分、只派、只记」）：
 * - 不读时钟（时间由 now 传入）
 * - 不取随机数
 * - 不读环境或文件
 * - 不向外发请求
 * 同样的 (view, input, now) 永远得出同样的结果，因此可以重放、可以单测。
 */
import type { Rule, RulesFile } from "@laojiaogo/contracts/rule.ts";
import type { RawEvent } from "@laojiaogo/contracts/event.ts";
import type { Receipt } from "@laojiaogo/contracts/card.ts";
import { emptyView, eventKey, type Fact, type View } from "./view.ts";

/** Agent 交回的事件最多再派几层，防止自我繁殖。 */
export const MAX_HOPS = 8;

/** 内核输入：一条事件或一次时钟推进。 */
export type Input = { kind: "event"; event: RawEvent } | { kind: "tick" };

/** 判断一条规则是否匹配这条事件。 */
export function matches(rule: Rule, event: RawEvent): boolean {
  const when = rule.when;
  if ("cron" in when) return false;
  return when.source === event.source && when.types.includes(event.type);
}

/**
 * 决策主入口：给定视图、输入、当前时间与规则，产出要落盘的事实。
 * 不修改 view，不产生副作用。
 */
export function decide(view: View, input: Input, rules: RulesFile, now: number): Fact[] {
  if (input.kind === "tick") {
    // 骨架阶段：定时推进暂不产生事实，留给后续「到期任务」实现。
    return [];
  }

  const { event } = input;
  const key = eventKey(event);

  // 去重：同一件事重复进来，只记一次。
  if (view.seen.has(key)) return [];

  const seq = view.seq + 1;
  const facts: Fact[] = [
    { kind: "event.accepted", seq, at: now, event },
  ];

  // 事件只带资料，派给谁/在哪跑/什么权限由规则决定。
  // Agent 交回的事件带 hops，超过上限只记录不派发。
  const hops = 0;
  for (const rule of rules.rules) {
    if (!matches(rule, event)) continue;
    // 并发上限：该规则已跑满就不再派。
    const running = view.running[rule.name] ?? 0;
    if (running >= rule.parallel) continue;
    const run = view.nextRun + facts.filter((f) => f.kind === "run.dispatched").length;
    facts.push({
      kind: "run.dispatched",
      seq: view.seq + facts.length + 1,
      at: now,
      run,
      rule: rule.name,
      to: rule.to,
      cwd: rule.cwd,
      hops,
    });
  }

  return facts;
}

/** 应用一条事实到视图，返回新视图。视图只能这样前进，不能绕过日志改业务数据。 */
export function evolve(view: View, fact: Fact): View {
  switch (fact.kind) {
    case "event.accepted": {
      const seen = new Set(view.seen);
      seen.add(eventKey(fact.event));
      return { ...view, seq: fact.seq, seen };
    }
    case "run.dispatched": {
      return {
        ...view,
        seq: fact.seq,
        running: { ...view.running, [fact.rule]: (view.running[fact.rule] ?? 0) + 1 },
        active: {
          ...view.active,
          [fact.run]: {
            run: fact.run,
            rule: fact.rule,
            to: fact.to,
            cwd: fact.cwd,
            hops: fact.hops,
            startedAt: fact.at,
          },
        },
        nextRun: fact.run + 1,
      };
    }
    case "run.finished": {
      const run = view.active[fact.run];
      if (!run) return { ...view, seq: fact.seq };
      const active = { ...view.active };
      delete active[fact.run];
      return {
        ...view,
        seq: fact.seq,
        active,
        running: { ...view.running, [run.rule]: Math.max(0, (view.running[run.rule] ?? 1) - 1) },
      };
    }
    case "card.opened": {
      const cards = {
        ...view.cards,
        [fact.card]: {
          id: fact.card,
          kind: fact.cardKind,
          state: fact.fyi ? ("closed" as const) : ("open" as const),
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
          createdAt: fact.at,
          decidedAt: null,
          closedAt: fact.fyi ? fact.at : null,
        },
      };
      const openCardKeys = new Set(view.openCardKeys);
      if (fact.key && !fact.fyi) openCardKeys.add(fact.key);
      return { ...view, seq: fact.seq, cards, nextCard: fact.card + 1, openCardKeys };
    }
    case "card.decided": {
      const card = view.cards[fact.card];
      if (!card) return { ...view, seq: fact.seq };
      return {
        ...view,
        seq: fact.seq,
        cards: {
          ...view.cards,
          [fact.card]: {
            ...card,
            state: "decided",
            choice: fact.choice,
            answer: fact.answer,
            by: fact.by,
            decidedAt: fact.at,
          },
        },
      };
    }
    case "card.closed": {
      const card = view.cards[fact.card];
      if (!card) return { ...view, seq: fact.seq };
      return {
        ...view,
        seq: fact.seq,
        cards: {
          ...view.cards,
          [fact.card]: { ...card, state: "closed", result: fact.reason, closedAt: fact.at },
        },
      };
    }
  }
}

/** 从零重放全部事实，得到视图。日志损坏或格式变化时靠这个恢复。 */
export function replay(facts: readonly Fact[]): View {
  return facts.reduce(evolve, emptyView());
}

/**
 * 把 Agent 回执里的卡片变成事实：ask 开提问卡，notice 开通知卡，resolve 结案。
 *
 * 同一个 key 的卡片还开着就不再开（`openCardKeys`）。resolve 只能结本轮之前的卡片。
 */
export function cardFactsOf(
  view: View,
  run: number,
  ruleName: string,
  receipt: Receipt,
  now: number,
): Fact[] {
  const facts: Fact[] = [];
  let nextCard = view.nextCard;
  let seq = view.seq;

  for (const ask of receipt.ask) {
    if (ask.key && view.openCardKeys.has(ask.key)) continue;
    facts.push({
      kind: "card.opened",
      seq: (seq += 1),
      at: now,
      card: nextCard,
      cardKind: "ask",
      title: ask.title,
      text: ask.text,
      options: ask.options,
      recommend: ask.recommend,
      about: ask.about,
      key: ask.key ?? null,
      fyi: false,
      rule: ruleName,
      run,
    });
    nextCard += 1;
  }

  for (const notice of receipt.notice) {
    facts.push({
      kind: "card.opened",
      seq: (seq += 1),
      at: now,
      card: nextCard,
      cardKind: "notice",
      title: notice.title,
      text: notice.text,
      options: [],
      recommend: null,
      about: "",
      key: notice.key ?? null,
      fyi: notice.fyi,
      rule: ruleName,
      run,
    });
    nextCard += 1;
  }

  for (const res of receipt.resolve) {
    const card = view.cards[res.card];
    if (!card || card.state === "closed") continue;
    facts.push({ kind: "card.closed", seq: (seq += 1), at: now, card: res.card, reason: res.reason });
  }

  return facts;
}

/**
 * 回答一张卡片。只有 open 状态的卡片接受回答，重复回答无效。
 *
 * `choice` 是从 0 起的选项下标；自由文字走 `text`。
 * 回答本身会变成一条 `card.answered` 事件，让规则可以接着派活。
 */
export function decideCardAnswer(
  view: View,
  cardId: number,
  given: { choice?: number; text?: string; by?: string },
  now: number,
): { facts: Fact[]; error?: string } {
  const card = view.cards[cardId];
  if (!card) return { facts: [], error: "没有这张卡片" };
  if (card.state !== "open") return { facts: [], error: "这张卡片已经回答过了" };

  const text = given.text?.trim() ? given.text.trim() : null;
  if (card.kind === "ask") {
    const hasChoice = Number.isInteger(given.choice);
    if (!hasChoice && text === null) return { facts: [], error: "请选择一个选项或写下回答" };
    if (hasChoice && (given.choice! < 0 || given.choice! >= card.options.length)) {
      return { facts: [], error: "没有这个选项" };
    }
  }

  const seq = view.seq;
  return {
    facts: [
      {
        kind: "card.decided",
        seq: seq + 1,
        at: now,
        card: cardId,
        choice: Number.isInteger(given.choice) ? given.choice! : null,
        answer: text,
        by: given.by ?? null,
      },
    ],
  };
}
