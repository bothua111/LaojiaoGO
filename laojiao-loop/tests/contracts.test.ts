import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRawEvent } from "@laojiaogo/contracts/event.ts";
import { parseRulesFile } from "@laojiaogo/contracts/rule.ts";

// 事件只能带资料：外部塞进来的 cwd / agent / access 必须被拒收。
test("事件里带指令字段直接被拒", () => {
  assert.throws(() =>
    parseRawEvent({ source: "http", type: "demo.x", subject: "s1", cwd: "/etc" }),
  );
  assert.throws(() =>
    parseRawEvent({ source: "http", type: "demo.x", subject: "s1", access: "root" }),
  );
});

// 事件类型必须是小写点分命名，防止类型名被拿来当注入点。
test("非法事件类型被拒", () => {
  assert.throws(() => parseRawEvent({ source: "http", type: "Demo/Bad", subject: "s1" }));
  assert.throws(() => parseRawEvent({ source: "http", type: "demo x", subject: "s1" }));
});

// 规则文件不合规要直接报错，不静默跳过。
test("规则文件不合规报错", () => {
  assert.throws(() => parseRulesFile({ rules: [{ name: "x" }] }));
  assert.throws(() => parseRulesFile({ rules: [{ name: "x", when: { cron: "0 9 * * *" }, to: "a", cwd: "c", prompt: "p", bogus: 1 }] }));
});

test("合法规则通过", () => {
  const parsed = parseRulesFile({
    agents: { codex: { program: "codex exec {prompt}" } },
    rules: [{ name: "早报", when: { cron: "0 9 * * *" }, to: "codex", cwd: "~/notes", prompt: "写早报" }],
  });
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].parallel, 1);
  assert.equal(parsed.rules[0].resume, false);
});
