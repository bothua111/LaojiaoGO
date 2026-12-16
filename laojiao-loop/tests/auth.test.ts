import { test } from "node:test";
import assert from "node:assert/strict";
import { describeAuth, resolveAuth } from "@laojiaogo/kernel/auth.ts";

/**
 * 鉴权策略：两条路互斥，启动前定好。
 *
 * 判定是纯函数 —— 输入环境快照，输出不含密钥的事实。
 */

// 没写策略就是账号登录，永远就绪（登录失败是运行期的事）。
test("没写策略就是账号登录", () => {
  const facts = resolveAuth({ env: {} });
  assert.equal(facts.strategy, "login");
  assert.equal(facts.ready, true);
  assert.deepEqual(facts.missingEnv, []);
});

// 走网关但缺密钥 → 不就绪，报出缺哪个变量（只报名，不报值）。
test("走网关缺密钥就不就绪", () => {
  const facts = resolveAuth({
    strategy: "gateway",
    envFrom: { MYGW_KEY: "LAOJIAOGO_TRAE_GW_KEY" },
    env: {},
  });
  assert.equal(facts.strategy, "gateway");
  assert.equal(facts.ready, false);
  assert.deepEqual(facts.missingEnv, ["LAOJIAOGO_TRAE_GW_KEY"]);
  assert.deepEqual(facts.presentEnv, []);
});

// 密钥到位 → 就绪，且只记变量名不记值。
test("密钥到位就就绪，且不泄漏值", () => {
  const secret = "sk-very-secret-value";
  const facts = resolveAuth({
    strategy: "gateway",
    envFrom: { MYGW_KEY: "LAOJIAOGO_TRAE_GW_KEY" },
    env: { LAOJIAOGO_TRAE_GW_KEY: secret },
  });
  assert.equal(facts.ready, true);
  assert.deepEqual(facts.presentEnv, ["LAOJIAOGO_TRAE_GW_KEY"]);
  // 事实里不能出现密钥本体
  assert.equal(JSON.stringify(facts).includes(secret), false, "判定结果里不该带密钥");
});

// 走网关不会因为缺密钥就退回到账号登录 —— 两条路互斥。
test("走网关缺密钥不会退回账号登录", () => {
  const facts = resolveAuth({
    strategy: "gateway",
    envFrom: { MYGW_KEY: "LAOJIAOGO_TRAE_GW_KEY" },
    env: {},
  });
  assert.equal(facts.strategy, "gateway", "策略不该被悄悄改掉");
  assert.equal(facts.ready, false);
});

// 说明文字要能直接当 unavailable 原因用。
test("说明文字写清缺哪个变量", () => {
  const facts = resolveAuth({
    strategy: "gateway",
    envFrom: { MYGW_KEY: "LAOJIAOGO_TRAE_GW_KEY" },
    env: {},
  });
  const text = describeAuth(facts, "trae");
  assert.ok(text.includes("LAOJIAOGO_TRAE_GW_KEY"), `说明要写出变量名：${text}`);
  assert.ok(text.includes("trae"), "说明里要带上 agent 名");
});

// 账号登录那条路的说明。
test("账号登录的说明", () => {
  const facts = resolveAuth({ env: {} });
  const text = describeAuth(facts, "qoder");
  assert.ok(text.includes("qoder"));
  assert.ok(text.includes("登录"));
});
