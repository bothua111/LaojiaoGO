import { test } from "node:test";
import assert from "node:assert/strict";
import { decideCardAnswer, evolve, replay, cardFactsOf } from "@laojiaogo/kernel/decide.ts";
import { emptyView, type Fact } from "@laojiaogo/kernel/view.ts";
import { parseRulesFile, type RulesFile } from "@laojiaogo/contracts/rule.ts";
import { parseReceipt } from "@laojiaogo/contracts/card.ts";

/**
 * 会话占约在事实日志里的行为。
 *
 * `run.claimed` 写进租约，`run.released` 才放；被占着的会话不许再接。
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

const receipt = parseReceipt(
  '```agent-autoloop\n{"ask":[{"title":"怎么发货","text":"两种方式","options":["快递","自提"],"key":"ship"}]}\n```',
).receipt!;

/** 一张开着卡的视图，第 1 轮用的会话是 sess-A。 */
function viewWithCard() {
  let view = replay(cardFactsOf(emptyView(), 1, "发货确认", receipt, 1000));
  view = evolve(view, {
    kind: "run.started",
    seq: view.seq + 1,
    at: 1300,
    run: 1,
    session: "sess-A",
  } as Fact);
  return view;
}

// 写 claim 就占上了；写 release 才放。
test("claim 占上、release 放掉", () => {
  let view = viewWithCard();
  assert.equal(view.leases["sess-A"], undefined, "一开始不该有租约");

  const claim: Fact = {
    kind: "run.claimed",
    seq: view.seq + 1,
    at: 1400,
    run: 2,
    session: "sess-A",
    owner: { pid: 1234, startTime: "777", spawnToken: "tok-1" },
    fence: 1,
  };
  view = evolve(view, claim);
  assert.ok(view.leases["sess-A"], "claim 之后该有租约");
  assert.equal(view.leases["sess-A"].owner.spawnToken, "tok-1");
  assert.equal(view.leases["sess-A"].fence, 1);

  const release: Fact = { kind: "run.released", seq: view.seq + 1, at: 1500, run: 2, session: "sess-A" };
  view = evolve(view, release);
  assert.equal(view.leases["sess-A"], undefined, "release 之后该放掉");
});

// 栅栏号不比现有的高就忽略：基于过期记录做的决定不算数。
test("栅栏号低的占用被忽略", () => {
  let view = viewWithCard();
  const claim: Fact = {
    kind: "run.claimed",
    seq: view.seq + 1,
    at: 1400,
    run: 2,
    session: "sess-A",
    owner: { pid: 1234, startTime: "777", spawnToken: "tok-1" },
    fence: 5,
  };
  view = evolve(view, claim);
  assert.equal(view.leases["sess-A"].fence, 5);

  // 栅栏号更低的占用：忽略，租约不动
  const stale: Fact = {
    kind: "run.claimed",
    seq: view.seq + 1,
    at: 1450,
    run: 3,
    session: "sess-A",
    owner: { pid: 5678, startTime: "999", spawnToken: "tok-2" },
    fence: 3,
  };
  view = evolve(view, stale);
  assert.equal(view.leases["sess-A"].fence, 5, "低栅栏号的占用不该覆盖");
  assert.equal(view.leases["sess-A"].owner.spawnToken, "tok-1");

  // 栅栏号更高的占用：接管
  const newer: Fact = {
    kind: "run.claimed",
    seq: view.seq + 1,
    at: 1500,
    run: 4,
    session: "sess-A",
    owner: { pid: 5678, startTime: "999", spawnToken: "tok-2" },
    fence: 6,
  };
  view = evolve(view, newer);
  assert.equal(view.leases["sess-A"].fence, 6);
  assert.equal(view.leases["sess-A"].owner.spawnToken, "tok-2");
});

// 别人的 release 无效：只有占用者本人能放。
test("别人的 release 无效", () => {
  let view = viewWithCard();
  const claim: Fact = {
    kind: "run.claimed",
    seq: view.seq + 1,
    at: 1400,
    run: 2,
    session: "sess-A",
    owner: { pid: 1234, startTime: "777", spawnToken: "tok-1" },
    fence: 1,
  };
  view = evolve(view, claim);
  // run 99 并没有占过 sess-A
  const wrong: Fact = { kind: "run.released", seq: view.seq + 1, at: 1500, run: 99, session: "sess-A" };
  view = evolve(view, wrong);
  assert.ok(view.leases["sess-A"], "不是占用者的 release 不该放掉租约");
});

// 会话被占着时，回答卡片不接回原会话（换新的）。
test("会话被占着就不接回原会话", () => {
  let view = viewWithCard();
  view = evolve(view, {
    kind: "run.claimed",
    seq: view.seq + 1,
    at: 1400,
    run: 2,
    session: "sess-A",
    owner: { pid: 1234, startTime: "777", spawnToken: "tok-1" },
    fence: 1,
  } as Fact);

  const result = decideCardAnswer(view, 1, { choice: 0 }, 2000, rules);
  const dispatched = result.facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched && dispatched.kind === "run.dispatched");
  assert.equal(dispatched.resume, null, "被占着的会话不许接");
});

// 没人占时照样接回原会话。
test("会话空闲就照常接回", () => {
  const view = viewWithCard();
  const result = decideCardAnswer(view, 1, { choice: 0 }, 2000, rules);
  const dispatched = result.facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched && dispatched.kind === "run.dispatched");
  assert.equal(dispatched.resume, "sess-A");
});
