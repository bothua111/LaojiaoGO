/**
 * 工作流：DSL 校验、编译、资料展开、内核衔接。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compileWorkflow,
  expandPrompt,
  loadRulesWithWorkflows,
  parseStepRuleName,
  parseWorkflow,
  stepDoneType,
} from "@laojiaogo/kernel/workflow.ts";
import { decide, evolve } from "@laojiaogo/kernel/decide.ts";
import { emptyView } from "@laojiaogo/kernel/view.ts";
import type { RulesFile } from "@laojiaogo/contracts/rule.ts";
import type { Fact } from "@laojiaogo/kernel/view.ts";

const sample = {
  id: "demo-flow",
  name: "演示工作流",
  enabled: true,
  description: "两步：写 → 发",
  trigger: { source: "http", types: ["hot.item.collected"] },
  steps: [
    { id: "write", kind: "agent", to: "workbuddy", resume: false, prompt: "写：{{payload.title}}，资料 {{payload.items}}" },
    { id: "publish", kind: "publish", channel: "wechat-draft", resume: false },
  ],
};

function fixtureRules(): RulesFile {
  return {
    agents: { workbuddy: { program: "workbuddy" } },
    rules: [{ name: "手动", when: { source: "manual", types: ["demo.ping"] }, to: "workbuddy", cwd: ".", prompt: "你好", parallel: 1, resume: false }],
  };
}

test("工作流校验：publish 只能在最后一步", () => {
  const bad = {
    ...sample,
    steps: [sample.steps[1], sample.steps[0]],
  };
  assert.throws(() => parseWorkflow(bad), /publish/);
});

test("工作流校验：agent 步骤必须有 to 和 prompt", () => {
  const bad = { ...sample, steps: [{ id: "only", kind: "agent", resume: false }, sample.steps[1]] };
  assert.throws(() => parseWorkflow(bad), /to/);
});

test("编译：第一步用 trigger，后面每步等步骤事件", () => {
  const rules = compileWorkflow(parseWorkflow(sample));
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0].name, "wf:demo-flow:write");
  assert.deepEqual(rules[0].when, { source: "http", types: ["hot.item.collected"] });
  assert.deepEqual(rules[0].to, "workbuddy");
  assert.deepEqual(rules[1].name, "wf:demo-flow:publish");
  assert.deepEqual(rules[1].when, { source: "agent", types: [stepDoneType("demo-flow", "publish")] });
  assert.deepEqual(rules[1].to, "publish:wechat-draft");
});

test("步骤规则名来回解析", () => {
  assert.deepEqual(parseStepRuleName("wf:demo-flow:write"), { workflowId: "demo-flow", stepId: "write" });
  assert.equal(parseStepRuleName("手动"), null);
});

test("提示词展开：payload 进模板，缺的键原样保留", () => {
  const out = expandPrompt(
    "标题 {{payload.title}}；条目 {{payload.items}}；产出 {{output}}；没有 {{payload.nope}}；不是 {{payload}}",
    { title: "大模型周报", items: [{ title: "a" }], output: "正文" },
  );
  assert.equal(out, "标题 大模型周报；条目 [{\"title\":\"a\"}]；产出 正文；没有 {{payload.nope}}；不是 {{payload}}");
});

test("loader：rules.json 与 workflows 编译合并", () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-"));
  try {
    writeFileSync(join(dir, "rules.json"), JSON.stringify(fixtureRules()), "utf8");
    mkdirSync(join(dir, "workflows"));
    writeFileSync(join(dir, "workflows", "demo-flow.json"), JSON.stringify(sample), "utf8");
    const merged = loadRulesWithWorkflows(join(dir, "rules.json"), join(dir, "workflows"));
    assert.equal(merged.rules.length, 3); // 手写 1 条 + 工作流编译出 2 条
    assert.ok(merged.rules.some((rule) => rule.name === "wf:demo-flow:write"));
    // 停用的工作流不编译
    writeFileSync(join(dir, "workflows", "demo-flow.json"), JSON.stringify({ ...sample, enabled: false }), "utf8");
    const merged2 = loadRulesWithWorkflows(join(dir, "rules.json"), join(dir, "workflows"));
    assert.equal(merged2.rules.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内核衔接：热点事件派出第一步，事件资料跟着走", () => {
  const workflow = parseWorkflow(sample);
  const rules: RulesFile = { agents: {}, rules: compileWorkflow(workflow) };
  const view = emptyView();
  const event = {
    source: "http" as const,
    type: "hot.item.collected",
    subject: "hot/ai/20261216120000",
    payload: { title: "Agent 元年", items: [{ title: "x" }] },
  };
  const facts = decide(view, { kind: "event", event }, rules, 1000);
  const dispatched = facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched && dispatched.kind === "run.dispatched");
  assert.equal(dispatched.rule, "wf:demo-flow:write");
  assert.ok(dispatched.event, "触发事件要跟着派发走");
  assert.deepEqual((dispatched.event as { payload: unknown }).payload, event.payload);
});

test("视图记下每轮的触发事件：回答重跑的那轮能找回原始资料", () => {
  const workflow = parseWorkflow(sample);
  const rules: RulesFile = { agents: {}, rules: compileWorkflow(workflow) };
  let view = emptyView();
  const event = {
    source: "http" as const,
    type: "hot.item.collected",
    subject: "hot/ai/20261216120000",
    payload: { title: "Agent 元年", items: [{ title: "x" }] },
  };
  const facts = decide(view, { kind: "event", event }, rules, 1000);
  for (const fact of facts) view = evolve(view, fact);
  assert.ok(view.triggers[1], "派发的轮次要在视图里留下触发事件");
  assert.deepEqual(view.triggers[1]!.payload, event.payload);
  // 没有触发事件的派发（如卡片回答）不污染 triggers
  view = evolve(view, { kind: "run.dispatched", seq: 9, at: 2000, run: 2, rule: "wf:demo-flow:write", to: "workbuddy", cwd: ".", hops: 0, resume: null } as Fact);
  assert.ok(view.triggers[1] && !view.triggers[2], "没有事件的派发不记 triggers");
});

test("内核衔接：步骤完成事件派出下一步，且能接回上一步的会话", () => {
  const resumeWorkflow = parseWorkflow({
    ...sample,
    steps: [{ ...sample.steps[0], resume: true }, { ...sample.steps[1], resume: true }],
  });
  const resumeRules: RulesFile = { agents: {}, rules: compileWorkflow(resumeWorkflow) };

  // 场景：写作这一轮已经开跑，记下了会话 sess-w，但还没结束。
  // publish 步骤配了 resume：要接回写作的会话接着写。
  let view = emptyView();
  view = evolve(view, {
    kind: "event.accepted",
    seq: 1,
    at: 1000,
    event: { source: "http", type: "hot.item.collected", subject: "hot/ai/1", payload: {}, hops: 0, resumeRun: null },
  } as Fact);
  view = evolve(view, {
    kind: "run.dispatched",
    seq: 2,
    at: 1000,
    run: 1,
    rule: "wf:demo-flow:write",
    to: "workbuddy",
    cwd: ".",
    hops: 0,
    resume: null,
  } as Fact);
  view = evolve(view, { kind: "run.started", seq: 3, at: 1100, run: 1, session: "sess-w" } as Fact);

  const done = {
    source: "agent" as const,
    type: stepDoneType("demo-flow", "publish"),
    subject: "wf/demo-flow/write#1",
    payload: { output: "成稿" },
    hops: 0,
    resumeRun: 1,
  };
  const facts = decide(view, { kind: "event", event: done }, resumeRules, 2000);
  const dispatched = facts.find((f) => f.kind === "run.dispatched");
  assert.ok(dispatched && dispatched.kind === "run.dispatched");
  assert.equal(dispatched.rule, "wf:demo-flow:publish");
  assert.equal(dispatched.resume, "sess-w", "publish 步骤接回写作的会话");
});
