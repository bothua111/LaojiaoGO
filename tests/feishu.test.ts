import { test } from "node:test";
import assert from "node:assert/strict";
import {
  idempotencyKey,
  literal,
  parseAction,
  renderCard,
  type FeishuCardSource,
} from "@laojiaogo/kernel/feishu.ts";

/**
 * 飞书通道的卡片渲染与点击解析。
 *
 * 这些断言对应 agent-autoloop 的 `plugins/feishu/channel.ts` 的实测行为：
 * - Agent 写的字进 markdown 要转义，否则它的标记会被当真
 * - 开着的卡片要有选项按钮，结算之后按钮要没掉、结果写上去
 * - 点击要么带 `{card, choice}`（选项按钮），要么按钮名里带卡片编号（表单提交）
 * - 不是本系统的点击不能当成回答
 * - 幂等键不能带版本：送达回报丢了重发时不能多出一条消息
 */

/** 造一张开着的提问卡。 */
function askCard(overrides: Partial<FeishuCardSource> = {}): FeishuCardSource {
  return {
    id: 5,
    kind: "ask",
    state: "open",
    title: "选个颜色",
    text: "用哪个颜色",
    options: ["红", "蓝"],
    recommend: 1,
    choice: null,
    answer: null,
    result: null,
    rule: "发货确认",
    link: "http://127.0.0.1:3101/c/5/1000/cred",
    ...overrides,
  };
}

/** 卡片里所有 markdown 元素的正文。 */
function markdownTexts(card: ReturnType<typeof renderCard>): string[] {
  return card.body.elements
    .filter((el) => el.tag === "markdown")
    .map((el) => String(el.content));
}

/** 卡片里所有回调按钮带的值。 */
function callbackValues(card: ReturnType<typeof renderCard>): unknown[] {
  const values: unknown[] = [];
  for (const el of card.body.elements) {
    for (const behavior of (el.behaviors ?? []) as { value?: unknown }[]) {
      values.push(behavior.value);
    }
  }
  return values;
}

// Agent 写的字不能被当成 markdown 标记。
test("Agent 写的字按原样显示", () => {
  assert.equal(literal("a*b_c`d[e]"), "a&#42;b&#95;c&#96;d&#91;e&#93;");
  assert.ok(!literal("*重要*").includes("*"), "转义后不该还有星号");
});

test("卡片正文里的标记被转义", () => {
  const card = renderCard(askCard({ text: "**别当粗体**" }));
  const texts = markdownTexts(card);
  assert.ok(
    texts.some((t) => t.includes("&#42;&#42;别当粗体&#42;&#42;")),
    `正文没转义：${JSON.stringify(texts)}`,
  );
});

// 开着的卡片要能点。
test("开着的卡片有选项按钮", () => {
  const card = renderCard(askCard());
  const values = callbackValues(card);
  assert.deepEqual(values, [
    { card: 5, choice: 0 },
    { card: 5, choice: 1 },
  ]);
});

// 结算之后按钮要没掉，结果要写上去。
test("结算之后按钮没了、结果写上去", () => {
  const card = renderCard(
    askCard({ state: "decided", choice: 1 }),
  );
  assert.deepEqual(callbackValues(card), [], "结算后不该还有能点的按钮");
  assert.ok(
    markdownTexts(card).some((t) => t.includes("你选了「蓝」")),
    `结果没写上去：${JSON.stringify(markdownTexts(card))}`,
  );
});

// 通知只有一个意思：处理完了。
test("通知提交表单就算处理完了", () => {
  const card = renderCard(
    askCard({
      id: 9,
      kind: "notice",
      options: [],
      title: "报个信",
      text: "",
    }),
  );
  // 通知的表单在选项之前。
  const form = card.body.elements.find((el) => el.tag === "form") as
    | { name: string; elements: { name: string }[] }
    | undefined;
  assert.ok(form, "通知要有处理说明的表单");
  assert.equal(form.name, "handling_note");
});

// 幂等键：同一张卡片重发不产生第二条消息。
test("幂等键不带版本", () => {
  assert.equal(idempotencyKey(5), "laojiaogo-card-5");
  assert.equal(idempotencyKey(5, 1), "laojiaogo-card-5-v1");
  assert.notEqual(idempotencyKey(5), idempotencyKey(5, 1));
});

// 选项按钮的点击。
test("选项按钮的点击解析成回答", () => {
  const answer = parseAction({
    action_value: JSON.stringify({ card: 5, choice: 1 }),
    operator_id: "ou_abc",
    message_id: "om_xyz",
  });
  assert.ok(answer);
  assert.equal(answer.card, 5);
  assert.equal(answer.choice, 1);
  assert.equal(answer.text, null);
  assert.equal(answer.by, "ou_abc");
  assert.equal(answer.ref, "om_xyz");
});

// 表单提交：编号在按钮名里。
test("表单提交的点击解析成文字回答", () => {
  const answer = parseAction({
    action_name: "ask_text_submit_7",
    form_value: JSON.stringify({ note: "都不合适，我写一个" }),
    operator_id: "ou_abc",
    message_id: "om_xyz",
  });
  assert.ok(answer);
  assert.equal(answer.card, 7);
  assert.equal(answer.choice, null);
  assert.equal(answer.text, "都不合适，我写一个");
});

// 空表单不算回答。
test("空的文字回答不算回答", () => {
  const answer = parseAction({
    action_name: "ask_text_submit_7",
    form_value: JSON.stringify({ note: "   " }),
    operator_id: "ou_abc",
  });
  assert.equal(answer, null);
});

// 不是本系统的点击不能当成回答。
test("别人的点击不算回答", () => {
  assert.equal(parseAction({ action_name: "some_other_button" }), null);
  assert.equal(parseAction({ action_value: JSON.stringify({ card: "abc" }) }), null);
  assert.equal(parseAction(null), null);
  assert.equal(parseAction("不是对象"), null);
});

// 通知的表单提交等于选了「处理完了」。
test("通知的表单提交当成选择", () => {
  const answer = parseAction({
    action_name: "handling_note_submit_9",
    form_value: JSON.stringify({ note: "已经处理了" }),
    operator_id: "ou_abc",
    message_id: "om_xyz",
  });
  assert.ok(answer);
  assert.equal(answer.card, 9);
  assert.equal(answer.choice, 0);
  assert.equal(answer.text, "已经处理了");
});
