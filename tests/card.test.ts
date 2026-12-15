import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReceipt, type Receipt } from "@laojiaogo/contracts/card.ts";
import { cardFactsOf, decideCardAnswer, replay } from "@laojiaogo/kernel/decide.ts";
import { emptyView } from "@laojiaogo/kernel/view.ts";
import { cardPage } from "@laojiaogo/kernel/card-page.ts";
import { cardCredentialValid, cardLink } from "@laojiaogo/kernel/credentials.ts";

// 没有回执块就只是普通输出，不该被当成回执。
test("没有回执块时 receipt 为 null", () => {
  const { receipt, summary } = parseReceipt("事情办完了。\n\n这是一段普通说明。");
  assert.equal(receipt, null);
  assert.equal(summary, "事情办完了。");
});

// 标准格式：```agent-autoloop 块。
test("解析 agent-autoloop 回执块", () => {
  const output = [
    "需要你决定发货方式。",
    "",
    "```agent-autoloop",
    '{ "ask": [{ "title": "怎么发货", "text": "两种方式今天都能发出", "options": ["快递", "自提"], "recommend": 0, "key": "ship" }] }',
    "```",
  ].join("\n");
  const { receipt, summary } = parseReceipt(output);
  assert.equal(summary, "需要你决定发货方式。");
  assert.ok(receipt);
  assert.equal(receipt.ask.length, 1);
  assert.equal(receipt.ask[0].options[0], "快递");
  assert.equal(receipt.ask[0].recommend, 0);
});

// 回执写错不重做业务：解析失败就当没有回执。
test("回执 JSON 坏了当作没有回执", () => {
  const output = ["结论。", "", "```agent-autoloop", "{ 这不是 JSON", "```"].join("\n");
  const { receipt, summary } = parseReceipt(output);
  assert.equal(receipt, null);
  assert.equal(summary, "结论。");
});

// 标错代码块语言（写成 json）也要认。
test("json 代码块里的回执也认", () => {
  const output = ["结论。", "", "```json", '{ "notice": [{ "title": "干完了" }] }', "```"].join("\n");
  const { receipt } = parseReceipt(output);
  assert.ok(receipt);
  assert.equal(receipt.notice.length, 1);
});

// 普通的 json 代码块不受影响。
test("普通 json 代码块不当回执", () => {
  const output = ["结论。", "", "```json", '{ "foo": 1 }', "```"].join("\n");
  const { receipt } = parseReceipt(output);
  assert.equal(receipt, null);
});

const receipt: Receipt = {
  ask: [{ title: "怎么发货", text: "两种方式", options: ["快递", "自提"], recommend: 0, about: "", key: "ship" }],
  notice: [],
  resolve: [],
};

// 回执开出卡片。
test("回执开出卡片", () => {
  const facts = cardFactsOf(emptyView(), 7, "处理订单", receipt, 1000);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].kind, "card.opened");
  const opened = facts[0] as Extract<(typeof facts)[number], { kind: "card.opened" }>;
  assert.equal(opened.cardKind, "ask");
  assert.equal(opened.title, "怎么发货");
  assert.equal(opened.run, 7);
  assert.equal(opened.rule, "处理订单");
});

// 同一个 key 的卡片还开着就不再开。
test("同 key 的卡片不重复开", () => {
  const first = cardFactsOf(emptyView(), 1, "规则", receipt, 1000);
  const view = replay(first);
  const second = cardFactsOf(view, 2, "规则", receipt, 2000);
  assert.equal(second.length, 0);
});

// 卡片答了以后，同 key 可以再问一次（关掉之后再问是新的一次）。
test("卡片答了以后同 key 可以再问", () => {
  const opened = cardFactsOf(emptyView(), 1, "规则", receipt, 1000);
  let view = replay(opened);
  const answered = decideCardAnswer(view, 1, { choice: 0 }, 2000);
  view = replay(answered.facts);
  const again = cardFactsOf(view, 2, "规则", receipt, 3000);
  assert.equal(again.length, 1, "答完以后同 key 能再开一张");
});

// 回答卡片：选一个选项。
test("回答卡片记录选择", () => {
  const view = replay(cardFactsOf(emptyView(), 1, "规则", receipt, 1000));
  const result = decideCardAnswer(view, 1, { choice: 1, by: "本人" }, 2000);
  assert.equal(result.error, undefined);
  assert.equal(result.facts.length, 1);
  assert.equal(result.facts[0].kind, "card.decided");
  const decided = result.facts[0] as Extract<(typeof result.facts)[number], { kind: "card.decided" }>;
  assert.equal(decided.choice, 1);
  assert.equal(decided.by, "本人");
});

// 重复回答无效。
test("重复回答被拒", () => {
  let view = replay(cardFactsOf(emptyView(), 1, "规则", receipt, 1000));
  const first = decideCardAnswer(view, 1, { choice: 0 }, 2000);
  view = replay(first.facts);
  const second = decideCardAnswer(view, 1, { choice: 1 }, 3000);
  assert.ok(second.error);
  assert.equal(second.facts.length, 0);
});

// 越界的选项要被拒。
test("越界的选项被拒", () => {
  const view = replay(cardFactsOf(emptyView(), 1, "规则", receipt, 1000));
  const result = decideCardAnswer(view, 1, { choice: 9 }, 2000);
  assert.ok(result.error);
});

// 有选项的卡片不能只写文字（照 agent-autoloop：要么选，要么写，但选了就得在范围内）。
test("选了越界选项同时写文字也拒", () => {
  const view = replay(cardFactsOf(emptyView(), 1, "规则", receipt, 1000));
  const result = decideCardAnswer(view, 1, { choice: 9, text: "随便说" }, 2000);
  assert.ok(result.error);
});

// 卡片页必须转义 Agent 写的内容，防止 XSS。
test("卡片页转义 Agent 写的内容", () => {
  const facts = cardFactsOf(
    emptyView(),
    1,
    "规则",
    {
      ask: [{ title: "<script>alert(1)</script>", text: "a\"b'c", options: [], recommend: null, about: "" }],
      notice: [],
      resolve: [],
    },
    1000,
  );
  const view = replay(facts);
  const card = view.cards[1];
  const html = cardPage({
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
    link: null,
    rule: card.rule,
    run: card.run,
    createdAt: card.createdAt,
    decidedAt: card.decidedAt,
    closedAt: card.closedAt,
  });
  assert.ok(!html.includes("<script>"), "不能有可执行的 script 标签");
  assert.ok(html.includes("&lt;script&gt;"), "尖括号要被转义");
  assert.ok(html.includes("&quot;"));
  assert.ok(html.includes("&#39;"));
});

// 卡片链接的凭据由主密钥派生，校验必须严格。
test("卡片链接凭据校验", () => {
  const env = { secret: "s3cret", publicUrl: "http://127.0.0.1:3101" };
  const link = cardLink(env, 3, 1000);
  const m = /\/c\/3\/1000\/(.+)$/.exec(link);
  assert.ok(m);
  assert.ok(cardCredentialValid(env, 3, 1000, m[1]));
  assert.ok(!cardCredentialValid(env, 3, 1001, m[1]), "创建时间不同要拒");
  assert.ok(!cardCredentialValid(env, 4, 1000, m[1]), "编号不同要拒");
  assert.ok(!cardCredentialValid(env, 3, 1000, "wrong"), "凭据不对要拒");
});
