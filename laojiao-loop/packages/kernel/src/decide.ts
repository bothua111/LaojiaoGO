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
import type { RawEvent, KernelEvent } from "@laojiaogo/contracts/event.ts";
import { toKernelEvent } from "@laojiaogo/contracts/event.ts";
import type { Receipt } from "@laojiaogo/contracts/card.ts";
import { emptyView, eventKey, type Fact, type View } from "./view.ts";
import { nextTryAt } from "./delivery.ts";

/** Agent 交回的事件最多再派几层，防止自我繁殖。 */
export const MAX_HOPS = 8;

/** 内核输入：一条事件或一次时钟推进。 */
export type Input = { kind: "event"; event: KernelEvent } | { kind: "tick" };

/** 外部事件也可以直接交给 decide：缺省字段自动补上。 */
export type EventInput = { kind: "event"; event: RawEvent | KernelEvent } | { kind: "tick" };

/** 判断一条规则是否匹配这条事件。 */
export function matches(rule: Rule, event: KernelEvent): boolean {
  const when = rule.when;
  if ("cron" in when) return false;
  return when.source === event.source && when.types.includes(event.type);
}

/** 送达记录的键：一张卡片在一个通道上只有一条记录。 */
export function deliveryKey(card: number, channel: string): string {
  return `${card}:${channel}`;
}

/**
 * 算一条规则要不要接回某个旧会话：要接的话，会话还得是空闲的。
 *
 * 会话已被占用就不接：同一时刻一个会话只能有一个写者。
 * 租约还在（持有者生死不明）也算占用 —— 宁可等，不可双写。
 */
export function resumeSessionFor(view: View, rule: Rule, originRun: number | null): string | null {
  if (!rule.resume || originRun === null) return null;
  const originSession = view.sessions[originRun];
  if (!originSession) return null;
  const taken =
    view.leases[originSession] !== undefined ||
    Object.values(view.active).some(
      (other) => other.run !== originRun && other.resume !== null && other.resume === originSession,
    );
  return taken ? null : originSession;
}

/**
 * 决策主入口：给定视图、输入、当前时间与规则，产出要落盘的事实。
 * 不修改 view，不产生副作用。
 */
export function decide(view: View, input: EventInput, rules: RulesFile, now: number): Fact[] {
  if (input.kind === "tick") {
    // 骨架阶段：定时推进暂不产生事实，留给后续「到期任务」实现。
    return [];
  }

  const event: KernelEvent = toKernelEvent(input.event);
  const key = eventKey(event);

  // 去重：同一件事重复进来，只记一次。
  if (view.seen.has(key)) return [];

  const seq = view.seq + 1;
  const facts: Fact[] = [
    { kind: "event.accepted", seq, at: now, event },
  ];

  // 事件只带资料，派给谁/在哪跑/什么权限由规则决定。
  // Agent 交回的事件带 hops，超过上限只记录不派发。
  const hops = event.hops ?? 0;
  // 跳数熔断：Agent 交回的事件再派出去时累加，超过上限只记录不派发。
  if (hops > MAX_HOPS) return facts;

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
      resume: resumeSessionFor(view, rule, event.resumeRun),
      event,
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
            resume: fact.resume ?? null,
            answers: fact.answers ?? [],
            trigger: fact.event ?? null,
          },
        },
        // 触发事件记在视图里：卡片回答重跑的那一轮要找回原始资料。
        triggers: fact.event ? { ...view.triggers, [fact.run]: fact.event } : view.triggers,
        nextRun: fact.run + 1,
      };
    }
    case "run.started": {
      return {
        ...view,
        seq: fact.seq,
        sessions: { ...view.sessions, [fact.run]: fact.session },
      };
    }
    case "run.claimed": {
      // 占用：记下租约。栅栏号只增不减 —— 后来的持有者永远比先来的新。
      // 栅栏号不比现有的高就忽略：那是基于过期记录做的决定。
      const current = view.leases[fact.session];
      if (current && fact.fence <= current.fence) {
        return { ...view, seq: fact.seq };
      }
      return {
        ...view,
        seq: fact.seq,
        leases: {
          ...view.leases,
          [fact.session]: {
            session: fact.session,
            owner: fact.owner,
            fence: fact.fence,
            lastSeenAt: fact.at,
            expiresAt: fact.at,
          },
        },
        claimedByRun: { ...view.claimedByRun, [fact.run]: fact.session },
      };
    }
    case "run.released": {
      // 释放：只有持有者本人释放才算数，别人的释放忽略。
      const claimed = view.claimedByRun[fact.run];
      if (claimed !== fact.session) return { ...view, seq: fact.seq };
      const leases = { ...view.leases };
      delete leases[fact.session];
      const claimedByRun = { ...view.claimedByRun };
      delete claimedByRun[fact.run];
      return { ...view, seq: fact.seq, leases, claimedByRun };
    }
    case "run.finished": {
      const run = view.active[fact.run];
      if (!run) {
        return {
          ...view,
          seq: fact.seq,
          outcomes: { ...view.outcomes, [fact.run]: fact.note },
        };
      }
      const active = { ...view.active };
      delete active[fact.run];
      return {
        ...view,
        seq: fact.seq,
        active,
        outcomes: { ...view.outcomes, [fact.run]: fact.note },
        running: { ...view.running, [run.rule]: Math.max(0, (view.running[run.rule] ?? 1) - 1) },
        // 事项记着最近一次结束的轮次：回答来了要接回它。
        lastRunByLane: { ...view.lastRunByLane, [laneOf(run.rule, run.run)]: fact.run },
      };
    }
    case "card.delivered": {
      // 送达记录：卡片 + 通道 → 凭据。改了消息要靠 ref。
      const key = deliveryKey(fact.card, fact.channel);
      const current = view.deliveries[key];
      return {
        ...view,
        seq: fact.seq,
        deliveries: {
          ...view.deliveries,
          [key]: {
            card: fact.card,
            channel: fact.channel,
            ref: fact.ref,
            tries: (current?.tries ?? 0) + 1,
            firstTryAt: current?.firstTryAt ?? fact.at,
            notBefore: null,
            deliveredAt: fact.at,
            error: null,
            givenUp: false,
          },
        },
      };
    }
    case "card.deliveryFailed": {
      // 送不出去：记下原因，等一会儿再试。凭据保留（可能已经发出去了，只是回报丢了）。
      const key = deliveryKey(fact.card, fact.channel);
      const current = view.deliveries[key];
      const tries = (current?.tries ?? 0) + 1;
      const firstTryAt = current?.firstTryAt ?? fact.at;
      return {
        ...view,
        seq: fact.seq,
        deliveries: {
          ...view.deliveries,
          [key]: {
            card: fact.card,
            channel: fact.channel,
            ref: current?.ref ?? null,
            tries,
            firstTryAt,
            notBefore: nextTryAt(firstTryAt, tries),
            deliveredAt: current?.deliveredAt ?? null,
            error: fact.error,
            givenUp: false,
          },
        },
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
          session: fact.session,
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
      // 卡片答了就算这一轮结束，同 key 的 key 释放：关掉之后再问是新的一次。
      const openCardKeys = new Set(view.openCardKeys);
      if (card.key) openCardKeys.delete(card.key);
      return {
        ...view,
        seq: fact.seq,
        openCardKeys,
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
      const openCardKeys = new Set(view.openCardKeys);
      if (card.key) openCardKeys.delete(card.key);
      return {
        ...view,
        seq: fact.seq,
        openCardKeys,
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
  // 提问那一轮的会话：回答后要接回它。
  const session = view.sessions[run] ?? null;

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
      session,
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
      session,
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
 *
 * 回答本身会变成一条 `card.answered` 事件，重新入队原来的规则——
 * 这就是「你拍板 → Agent 接着干」的闭环。
 */
export function decideCardAnswer(
  view: View,
  cardId: number,
  given: { choice?: number; text?: string; by?: string },
  now: number,
  rules?: RulesFile,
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

  const chosen =
    card.kind === "ask" && Number.isInteger(given.choice) ? card.options[given.choice!] : null;

  let seq = view.seq;
  const facts: Fact[] = [
    {
      kind: "card.decided",
      seq: (seq += 1),
      at: now,
      card: cardId,
      choice: Number.isInteger(given.choice) ? given.choice! : null,
      answer: text,
      by: given.by ?? null,
    },
  ];

  // 通知类卡片答完就结案；提问类答完还要叫醒原来的 Agent。
  if (card.kind === "notice") {
    facts.push({ kind: "card.closed", seq: (seq += 1), at: now, card: cardId, reason: text ?? "已处理" });
    return { facts };
  }

  // 闭环：回答变成一条新事件，重新入队原来的规则。
  const rule = card.rule ? rules?.rules.find((r) => r.name === card.rule) : undefined;
  if (!rule || card.run === null) return { facts };

  // 并发上限：规则已经跑满就不再排，这一轮的回答照样记着。
  if ((view.running[rule.name] ?? 0) >= rule.parallel) return { facts };

  const event: KernelEvent = {
    source: "card",
    type: "card.answered",
    subject: card.title,
    payload: {
      card: cardId,
      title: card.title,
      choice: chosen,
      text,
      by: given.by ?? null,
      about: card.about,
    },
    hops: 0,
    resumeRun: card.run,
  };

  const eventKeyValue = eventKey(event);
  if (view.seen.has(eventKeyValue)) return { facts };

  facts.push({ kind: "event.accepted", seq: (seq += 1), at: now, event });

  const run = view.nextRun;
  // 尽量接回原来的会话：那个会话对应的是提问那一轮。
  const resume = resumeSessionFor(view, rule, card.run);

  facts.push({
    kind: "run.dispatched",
    seq: (seq += 1),
    at: now,
    run,
    rule: rule.name,
    to: rule.to,
    cwd: rule.cwd,
    hops: 0,
    resume,
    answers: [
      {
        card: cardId,
        title: card.title,
        choice: chosen,
        text,
        by: given.by ?? null,
      },
    ],
  });

  return { facts };
}

/** 事项的键：同一条规则下同一个对象算一件事。 */
export function laneOf(rule: string, run: number): string {
  return `${rule}#${run}`;
}
