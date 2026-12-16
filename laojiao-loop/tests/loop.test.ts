import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRulesFile, type RulesFile } from "@laojiaogo/contracts/rule.ts";
import { parseRawEvent } from "@laojiaogo/contracts/event.ts";
import type { Receipt } from "@laojiaogo/contracts/card.ts";
import { cardFactsOf, decide, decideCardAnswer, evolve, replay } from "@laojiaogo/kernel/decide.ts";
import { emptyView, type Fact, type View } from "@laojiaogo/kernel/view.ts";

/**
 * 闭环：你拍板 → 原来的 Agent 接着干。
 *
 * 照 agent-autoloop 的做法：回答不是直接塞回 Agent，而是变成一条
 * `card.answered` 事件，重新入队原来的规则，并尽量接回原来的会话。
 */

const rules = parseRulesFile({
  agents: { fake: { program: "fake" } },
  rules: [
    {
      name: "发货确认",
      when: { source: "manual", types: ["demo.ping"] },
      to: "fake",
      cwd: "/tmp",
      prompt: "干活",
      parallel: 1,
      resume: true,
    },
  ],
}) as RulesFile;

const askReceipt: Receipt = {
  ask: [{ title: "怎么发货", text: "两种方式", options: ["快递", "自提"], recommend: 0, about: "", key: "ship" }],
  notice: [],
  resolve: [],
};

/** 走一遍：事件 → 派活 → Agent 交回 ask → 卡片。 */
function scenario() {
  const event = parseRawEvent({ source: "manual", type: "demo.ping", subject: "e1" });
  const dispatched = decide(emptyView(), { kind: "event", event }, rules, 1000);
  let view = replay(dispatched);
  // 第一轮结束
  const finished: Fact = { kind: "run.finished", seq: view.seq + 1, at: 1100, run: 1, ok: true, note: "等你决定" };
  view = evolve(view, finished);
  // Agent 开了卡片
  const cardFacts = cardFactsOf(view, 1, "发货确认", askReceipt, 1200);
  view = replay([...dispatched, finished, ...cardFacts]);
  return view;
}

// 回答后要重新入队原规则。
test("回答后重新派活给原规则", () => {
  const view = scenario();
  const result = decideCardAnswer(view, 1, { choice: 1, by: "本人" }, 2000, rules);
  assert.equal(result.error, undefined);
  const kinds = result.facts.map((f) => f.kind);
  assert.ok(kinds.includes("card.decided"), "要记下回答");
  assert.ok(kinds.includes("event.accepted"), "回答要变成一条事件");
  assert.ok(kinds.includes("run.dispatched"), "要重新派活");

  const dispatched = result.facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched);
  assert.equal(dispatched.rule, "发货确认");
  assert.equal(dispatched.to, "fake");
});

// 新的一轮要带上回答的内容。
test("新的一轮带上回答内容", () => {
  const view = scenario();
  const result = decideCardAnswer(view, 1, { choice: 1, by: "本人" }, 2000, rules);
  const dispatched = result.facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched && dispatched.kind === "run.dispatched");
  const answers = dispatched.answers ?? [];
  assert.equal(answers.length, 1);
  assert.equal(answers[0].card, 1);
  assert.equal(answers[0].choice, "自提");
  assert.equal(answers[0].by, "本人");
});

// 回答生成的事件类型是 card.answered。
test("回答生成 card.answered 事件", () => {
  const view = scenario();
  const result = decideCardAnswer(view, 1, { choice: 0 }, 2000, rules);
  const accepted = result.facts.find((f) => f.kind === "event.accepted");
  assert.ok(accepted && accepted.kind === "event.accepted");
  assert.equal(accepted.event.source, "card");
  assert.equal(accepted.event.type, "card.answered");
  assert.equal(accepted.event.payload.choice, "快递");
});

// 通知类卡片答完就结案，不重新派活。
test("通知类卡片答完结案不派活", () => {
  const view = scenario();
  const noticeFacts = cardFactsOf(view, 1, "发货确认", {
    ask: [],
    notice: [{ title: "通知一下", text: "只是告知", fyi: false }],
    resolve: [],
  }, 1300);
  const withNotice = replay([...cardFactsOf(view, 1, "发货确认", askReceipt, 1200), ...noticeFacts]);
  const cardId = Math.max(...Object.keys(withNotice.cards).map(Number));
  const result = decideCardAnswer(withNotice, cardId, { text: "处理好了" }, 2000, rules);
  const kinds = result.facts.map((f) => f.kind);
  assert.ok(kinds.includes("card.closed"));
  assert.ok(!kinds.includes("run.dispatched"), "通知不该重新派活");
});

// 会话被别的轮次占着时，不接回那个会话。
test("会话被占用时开新会话", () => {
  // 用 parallel: 2 的规则，避免并发上限挡住派活。
  const loose = parseRulesFile({
    agents: { fake: { program: "fake" } },
    rules: [
      {
        name: "发货确认",
        when: { source: "manual", types: ["demo.ping"] },
        to: "fake",
        cwd: "/tmp",
        prompt: "干活",
        parallel: 2,
        resume: true,
      },
    ],
  }) as RulesFile;

  let view = scenario();
  // 第一轮用的会话
  const started: Fact = { kind: "run.started", seq: view.seq + 1, at: 1300, run: 1, session: "sess-A" };
  view = evolve(view, started);

  // 另一个轮次正占着 sess-A
  const occupied: Fact = {
    kind: "run.dispatched",
    seq: view.seq + 1,
    at: 1400,
    run: view.nextRun,
    rule: "发货确认",
    to: "fake",
    cwd: "/tmp",
    hops: 0,
    resume: "sess-A",
  };
  view = evolve(view, occupied);

  const result = decideCardAnswer(view, 1, { choice: 0 }, 2000, loose);
  const dispatched = result.facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched && dispatched.kind === "run.dispatched");
  assert.equal(dispatched.resume, null, "会话被占着就不接回");
});

// 会话没被占时，接回原来的会话。
test("会话空闲时接回原会话", () => {
  let view = scenario();
  const started: Fact = { kind: "run.started", seq: view.seq + 1, at: 1300, run: 1, session: "sess-A" };
  view = evolve(view, started);
  const result = decideCardAnswer(view, 1, { choice: 0 }, 2000, rules);
  const dispatched = result.facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched && dispatched.kind === "run.dispatched");
  assert.equal(dispatched.resume, "sess-A", "应该接回原来的会话");
});

// 规则没开 resume 就不接会话。
test("规则没开 resume 就不接会话", () => {
  const noResume = parseRulesFile({
    agents: { fake: { program: "fake" } },
    rules: [
      {
        name: "发货确认",
        when: { source: "manual", types: ["demo.ping"] },
        to: "fake",
        cwd: "/tmp",
        prompt: "干活",
        parallel: 1,
        resume: false,
      },
    ],
  }) as RulesFile;
  let view = scenario();
  const started: Fact = { kind: "run.started", seq: view.seq + 1, at: 1300, run: 1, session: "sess-A" };
  view = evolve(view, started);
  const result = decideCardAnswer(view, 1, { choice: 0 }, 2000, noResume);
  const dispatched = result.facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched && dispatched.kind === "run.dispatched");
  assert.equal(dispatched.resume, null);
});

// 重复回答不会重复派活。
test("重复回答不再派活", () => {
  const view = scenario();
  const first = decideCardAnswer(view, 1, { choice: 0 }, 2000, rules);
  const after = replay(first.facts);
  const second = decideCardAnswer(after, 1, { choice: 1 }, 3000, rules);
  assert.ok(second.error, "重复回答要被拒");
  assert.equal(second.facts.length, 0);
});

// 规则跑满时，回答只记着不派活。
test("并发满时回答只记不派活", () => {
  const view = scenario();
  // 手工把规则占满
  const busy: View = {
    ...view,
    running: { ...view.running, 发货确认: 1 },
  };
  const result = decideCardAnswer(busy, 1, { choice: 0 }, 2000, rules);
  const kinds = result.facts.map((f) => f.kind);
  assert.ok(kinds.includes("card.decided"), "回答照样记下");
  assert.ok(!kinds.includes("run.dispatched"), "跑满了就不派活");
});

// 外部事件不能自己设 hops 或续接目标。
test("外部事件不能设 hops 和续接目标", () => {
  assert.throws(() =>
    parseRawEvent({ source: "http", type: "demo.x", subject: "s", hops: 5 }),
  );
  assert.throws(() =>
    parseRawEvent({ source: "http", type: "demo.x", subject: "s", resumeRun: 3 }),
  );
});
