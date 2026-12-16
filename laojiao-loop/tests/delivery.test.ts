import { test } from "node:test";
import assert from "node:assert/strict";
import { deliveryDue, nextTryAt, RESEND_MINUTES } from "@laojiaogo/kernel/delivery.ts";
import { deliveryKey, evolve } from "@laojiaogo/kernel/decide.ts";
import { emptyView, type Fact } from "@laojiaogo/kernel/view.ts";

/**
 * 通知送不出去时的重试。
 *
 * 这些断言对应 agent-autoloop 的 `RESEND_AT` 机制：
 * - 从没送过的卡片立刻就送
 * - 送不出去要隔一段时间再送，越往后隔得越久
 * - 已经送成功的不再送（要改内容走更新那条路）
 * - 试满一小时就放弃，不能无限重试
 */

const now = 1_000_000_000;

/** 造一条送达失败的事实。 */
function failed(card: number, at: number): Fact {
  return {
    kind: "card.deliveryFailed",
    seq: at,
    at,
    card,
    channel: "feishu",
    error: "送不出去",
  };
}

/** 造一条送达成功的事实。 */
function delivered(card: number, at: number): Fact {
  return {
    kind: "card.delivered",
    seq: at,
    at,
    card,
    channel: "feishu",
    ref: "om_1",
  };
}

// 从没送过：立刻送。
test("从没送过的立刻就送", () => {
  assert.equal(deliveryDue(undefined, now), true);
});

// 送不出去：要等一段时间。
test("送出去了要等下次", () => {
  const view = evolve(emptyView(), failed(5, now));
  const record = view.deliveries[deliveryKey(5, "feishu")];
  assert.equal(record.tries, 1);
  assert.equal(record.error, "送不出去");
  assert.ok(record.notBefore !== null && record.notBefore > now, "刚失败就该定个将来的时间");
  assert.equal(deliveryDue(record, now), false, "刚失败不该马上重发");
  assert.equal(deliveryDue(record, record.notBefore!), true, "到了时间就该重发");
});

// 越往后隔得越久。
test("越往后隔得越久", () => {
  assert.ok(nextTryAt(now, 2) - now > nextTryAt(now, 1) - now);
  assert.ok(nextTryAt(now, 3) - now > nextTryAt(now, 2) - now);
  // 第一次失败后等 1 分钟。
  assert.equal(nextTryAt(now, 1) - now, 60_000);
});

// 已经送成功的：不再送。
test("送成功的不再送", () => {
  const view = evolve(emptyView(), delivered(5, now));
  const record = view.deliveries[deliveryKey(5, "feishu")];
  assert.equal(record.deliveredAt, now);
  assert.equal(record.ref, "om_1");
  assert.equal(deliveryDue(record, now + 10_000_000), false);
});

// 试满一小时：放弃。
test("试满一小时就放弃", () => {
  const record = {
    deliveredAt: null,
    firstTryAt: now,
    notBefore: null,
    givenUp: false,
  };
  // 一小时内还要送。
  assert.equal(deliveryDue(record, now + 30 * 60_000), true);
  // 超过一小时不送了。
  assert.equal(deliveryDue(record, now + 58 * 60_000), false);
});

// 重试次数记着，节奏不会因为重启丢掉。
test("重试次数跨重启保留", () => {
  let view = evolve(emptyView(), failed(5, now));
  view = evolve(view, failed(5, now + 60_000));
  const record = view.deliveries[deliveryKey(5, "feishu")];
  assert.equal(record.tries, 2);
  assert.equal(record.firstTryAt, now, "第一次的时间不能被覆盖");
  assert.equal(record.notBefore, now + 3 * 60_000, "第二次失败后按第三次的时间来");
});

// 送成功了错误要清掉。
test("送成功后错误清掉", () => {
  let view = evolve(emptyView(), failed(5, now));
  view = evolve(view, delivered(5, now + 60_000));
  const record = view.deliveries[deliveryKey(5, "feishu")];
  assert.equal(record.error, null);
  assert.equal(record.notBefore, null);
  assert.equal(record.deliveredAt, now + 60_000);
});

// 节奏表本身要对。
test("重试节奏是九档", () => {
  assert.equal(RESEND_MINUTES.length, 9);
  assert.equal(RESEND_MINUTES[0], 0);
});
