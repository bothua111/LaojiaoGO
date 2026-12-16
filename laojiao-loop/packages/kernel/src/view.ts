/**
 * 内核状态：视图（View）与事实（Fact）。
 *
 * 设计约束（照 agent-autoloop 的「事件溯源」）：
 * - 视图随时可以从事实日志重建，所以视图里的东西都是「算出来的」。
 * - 事实只追加，不改不删。
 * - 内核不读时钟、不取随机数、不读环境变量。时间由外壳传入。
 */
import type { KernelEvent } from "@laojiaogo/contracts/event.ts";
import type { ProcessIdentity, SessionLease } from "./lease.ts";

/** 一条落盘的事实。`seq` 单调递增，是唯一权威的次序。 */
export type Fact =
  | { kind: "event.accepted"; seq: number; at: number; event: KernelEvent }
  | {
      kind: "run.dispatched";
      seq: number;
      at: number;
      run: number;
      rule: string;
      to: string;
      cwd: string;
      /** 跳数：Agent 交回的事件再派出去时累加，超过上限停止派发。 */
      hops: number;
      /** 要接着的会话；接不上就开新的。 */
      resume?: string | null;
      /** 这一轮要交给 Agent 的回答（来自卡片）。 */
      answers?: RunAnswer[];
      /** 触发这一轮的事件：只带资料，worker 拿它展开提示词里的 `{{payload.*}}`。 */
      event?: KernelEvent;
    }
  | { kind: "run.finished"; seq: number; at: number; run: number; ok: boolean; note: string }
  | { kind: "run.started"; seq: number; at: number; run: number; session: string }
  /** 占用一个 Agent 会话：同一时刻只允许一个写者。 */
  | {
      kind: "run.claimed";
      seq: number;
      at: number;
      run: number;
      session: string;
      owner: ProcessIdentity;
      /** 栅栏号：单调递增，只有持有者能推进它。 */
      fence: number;
    }
  /** 释放占用：持有者确实退出了。 */
  | { kind: "run.released"; seq: number; at: number; run: number; session: string }
  /** 通道把卡片送到了。`ref` 是通道给的消息编号，用来改这条消息。 */
  | {
      kind: "card.delivered";
      seq: number;
      at: number;
      card: number;
      channel: string;
      /** 送达凭据；通道自己的消息编号。 */
      ref: string | null;
    }
  /** 通道没送出去。记下来，等下再试。 */
  | {
      kind: "card.deliveryFailed";
      seq: number;
      at: number;
      card: number;
      channel: string;
      error: string;
    }
  | CardFact;

import type { CardFact, CardState_ } from "./card.ts";

export type FactKind = Fact["kind"];

/** 一条回答：从卡片来的，带上卡片本身的信息。 */
export type RunAnswer = {
  card: number;
  title: string;
  /** 选中的选项文字；自由回答时是那句回答。 */
  choice: string | null;
  text: string | null;
  by: string | null;
};

/** 已派发、尚未结束的一轮。 */
export type ActiveRun = {
  run: number;
  rule: string;
  to: string;
  cwd: string;
  hops: number;
  startedAt: number;
  /** 要接着的会话；接不上就开新的。 */
  resume: string | null;
  /** 这一轮要交给 Agent 的回答。 */
  answers: RunAnswer[];
  /** 触发这一轮的事件（资料）；卡片回答派来的轮次没有事件。 */
  trigger: KernelEvent | null;
};

/** 内核视图：全部是事实算出来的只读快照。 */
export type View = {
  /** 最后一条事实的 seq，用来判断视图是否落后于日志。 */
  seq: number;
  /** 每条规则当前正在跑几轮。 */
  running: Record<string, number>;
  /** 正在跑的轮次详情。 */
  active: Record<number, ActiveRun>;
  /** 下一轮编号。 */
  nextRun: number;
  /** 已经处理过的事件指纹，用于去重。 */
  seen: Set<string>;
  /** 全部卡片，按编号。 */
  cards: Record<number, CardState_>;
  /** 下一张卡片编号。 */
  nextCard: number;
  /** 已经用过的卡片 key（同事项同 key 只开一张）。 */
  openCardKeys: Set<string>;
  /** 每一轮用过的会话，轮次编号 → 会话。 */
  sessions: Record<number, string>;
  /** 每一轮的结局，轮次编号 → 摘要。 */
  outcomes: Record<number, string>;
  /** 每个事项（规则名+对象）最近一次结束的轮次。 */
  lastRunByLane: Record<string, number>;
  /** 正在被占用的 Agent 会话。同一时刻一个会话只有一个持有者。 */
  leases: Record<string, SessionLease>;
  /** 每轮占用了哪个会话（轮次 → 会话），用来释放。 */
  claimedByRun: Record<number, string>;
  /** 每一轮的触发事件（轮次 → 事件）：回答重跑的那一轮要靠它找回原始资料。 */
  triggers: Record<number, KernelEvent>;
  /** 每张卡片在每个通道的送达记录（卡片 + 通道 → 凭据）。 */
  deliveries: Record<string, CardDelivery>;
};

/** 一次送达的记录。 */
export type CardDelivery = {
  card: number;
  channel: string;
  /** 通道给的消息编号；改消息、补发都要靠它。 */
  ref: string | null;
  /** 送过几次。 */
  tries: number;
  /** 第一次送出去的时间（没送过是 null）。 */
  firstTryAt: number | null;
  /** 下次可以再送的时间；没送成功过是 null。 */
  notBefore: number | null;
  /** 送出去了；null 表示还没送成功过。 */
  deliveredAt: number | null;
  /** 上次送不出去的原因。 */
  error: string | null;
  /** 试满一小时，放弃再送。卡片还开着，网页链接照样能回答。 */
  givenUp: boolean;
};

/** 空视图。从零重建日志时从这里开始。 */
export function emptyView(): View {
  return {
    seq: 0,
    running: {},
    active: {},
    nextRun: 1,
    seen: new Set(),
    cards: {},
    nextCard: 1,
    openCardKeys: new Set(),
    sessions: {},
    outcomes: {},
    lastRunByLane: {},
    leases: {},
    claimedByRun: {},
    triggers: {},
    deliveries: {},
  };
}

/** 事件指纹：同一来源、类型、对象视为同一件事。 */
export function eventKey(event: { source: string; type: string; subject: string }): string {
  return `${event.source}|${event.type}|${event.subject}`;
}
