import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, evolve, replay } from "@laojiaogo/kernel/decide.ts";
import { emptyView, type View } from "@laojiaogo/kernel/view.ts";
import { parseRulesFile } from "@laojiaogo/contracts/rule.ts";
import { parseRawEvent } from "@laojiaogo/contracts/event.ts";

const rules = parseRulesFile({
  agents: { codex: { program: "codex exec {prompt}" } },
  rules: [
    {
      name: "处理 issue",
      when: { source: "github", types: ["issues.opened"] },
      to: "codex",
      cwd: "~/code/app",
      prompt: "处理这个 issue",
    },
  ],
});

const event = parseRawEvent({ source: "github", type: "issues.opened", subject: "repo#1" });

// 匹配的事件要派活，方向与目录只由规则决定。
test("匹配事件派活", () => {
  const facts = decide(emptyView(), { kind: "event", event }, rules, 1000);
  assert.equal(facts.length, 2);
  assert.equal(facts[0].kind, "event.accepted");
  assert.equal(facts[1].kind, "run.dispatched");
  const dispatched = facts[1] as Extract<(typeof facts)[number], { kind: "run.dispatched" }>;
  assert.equal(dispatched.rule, "处理 issue");
  assert.equal(dispatched.to, "codex");
  assert.equal(dispatched.cwd, "~/code/app");
});

// 不匹配的事件只记录，不派活。
test("不匹配事件不派活", () => {
  const other = parseRawEvent({ source: "cron", type: "cron.tick", subject: "t" });
  const facts = decide(emptyView(), { kind: "event", event: other }, rules, 1000);
  assert.equal(facts.length, 1);
  assert.equal(facts[0].kind, "event.accepted");
});

// 同一件事重复进来只记一次，防止重复派活。
test("重复事件不再派活", () => {
  const view = replay(decide(emptyView(), { kind: "event", event }, rules, 1000));
  const facts = decide(view, { kind: "event", event }, rules, 2000);
  assert.equal(facts.length, 0);
});

// 并发上限：规则跑满就不再派。
test("并发上限生效", () => {
  let view: View = emptyView();
  const first = decide(view, { kind: "event", event }, rules, 1000);
  view = replay(first);
  const second = decide(view, { kind: "event", event: parseRawEvent({ source: "github", type: "issues.opened", subject: "repo#2" }) }, rules, 2000);
  assert.equal(second.length, 1, "并发上限为 1，第二个事件不应被派发");
  assert.equal(second[0].kind, "event.accepted");
});

// 纯函数：同样的输入得出同样的输出。
test("决策是纯函数", () => {
  const a = decide(emptyView(), { kind: "event", event }, rules, 1000);
  const b = decide(emptyView(), { kind: "event", event }, rules, 1000);
  assert.deepEqual(a, b);
});

// 视图只能从事实重建，不能绕过日志改。
test("视图可从事实重放重建", () => {
  const facts = decide(emptyView(), { kind: "event", event }, rules, 1000);
  const view = replay(facts);
  assert.equal(view.seq, facts[facts.length - 1].seq);
  assert.equal(view.running["处理 issue"], 1);
  assert.equal(Object.keys(view.active).length, 1);
});

// 轮次结束后并发计数要回落。
test("轮次结束并发计数回落", () => {
  const dispatched = decide(emptyView(), { kind: "event", event }, rules, 1000);
  const view = replay(dispatched);
  const run = view.nextRun - 1;
  const finished = {
    kind: "run.finished" as const,
    seq: view.seq + 1,
    at: 2000,
    run,
    ok: true,
    note: "done",
  };
  const after = evolve(view, finished);
  assert.equal(after.running["处理 issue"], 0);
  assert.equal(Object.keys(after.active).length, 0);
});
