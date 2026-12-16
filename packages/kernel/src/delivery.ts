/**
 * 送达重试：卡片送不出去时，隔多久再送一次。
 *
 * 为什么要有：通知的价值全在「送到」上。送一次失败就放弃，
 * 人根本不知道有张卡在等他回答。
 *
 * 节奏照 agent-autoloop 的 `RESEND_AT`：
 * 第一次立刻送，之后隔 1、3、7、15、25、35、45、55 分钟各送一次，
 * 送满一小时就不再送（卡片还开着，网页链接照样能回答）。
 *
 * 「送不出去」和「送到了但回报丢了」不是一回事：
 * 后者可能飞书已经收到了，再送一次就会多出一条 ——
 * 所以幂等键由通道负责，重试不会重复送达。
 */

/** 距第一次送出去多少分钟再送一次。 */
export const RESEND_MINUTES = [0, 1, 3, 7, 15, 25, 35, 45, 55];

/** 试满这么久（毫秒）就放弃。 */
export const RESEND_WINDOW_MS = 57 * 60_000;

/**
 * 下次可以送的时间。
 *
 * `tries` 是已经试过几次（第一次送完是 1）。
 */
export function nextTryAt(firstTryAt: number, tries: number): number {
  const index = Math.min(Math.max(tries, 1), RESEND_MINUTES.length - 1);
  return firstTryAt + RESEND_MINUTES[index] * 60_000;
}

/** 送达记录里跟重试有关的那几个字段。 */
export type DeliveryState = {
  /** 送出去了；null 表示还没送成功过。 */
  deliveredAt: number | null;
  /** 第一次送出去的时间；没送过是 null。 */
  firstTryAt: number | null;
  /** 下次可以再送的时间；没送成功过是 null。 */
  notBefore: number | null;
  /** 试满一小时，放弃再送。 */
  givenUp: boolean;
};

/**
 * 这张卡片在这个通道上现在该不该送。
 *
 * 已经送出去了的不再送（要改内容走更新那条路）。
 * 还在冷却期里的不送。
 * 试满一小时的不送。
 */
export function deliveryDue(delivery: DeliveryState | undefined, now: number): boolean {
  // 从没送过：现在就送。
  if (!delivery) return true;
  if (delivery.givenUp) return false;
  if (delivery.deliveredAt !== null) return false;
  if (delivery.firstTryAt !== null && now - delivery.firstTryAt > RESEND_WINDOW_MS) return false;
  if (delivery.notBefore !== null && delivery.notBefore > now) return false;
  return true;
}
