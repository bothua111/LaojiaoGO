import { test } from "node:test";
import assert from "node:assert/strict";
import { adapterNamed, expandArgs, resolveAgent } from "@laojiaogo/kernel/agents.ts";
import { toLinuxPath, toWindowsPath } from "@laojiaogo/kernel/windows-bridge.ts";
import { parseReceipt } from "@laojiaogo/contracts/card.ts";

/**
 * Agent 适配器与 Windows 桥接。
 *
 * 这里的断言对应实测结果（2026-12-15）：
 * - 四个工具都要有内置适配（workbuddy / opencode / qoder / trae）
 * - 每个适配器的新会话与续接模板都要带 {prompt}
 * - Windows 路径互转要能来回
 */

const WANTED = ["workbuddy", "opencode", "qoder", "trae"];

/** 取适配器；没有就是配置错了，直接抛。 */
function mustAdapter(name: string) {
  const adapter = adapterNamed(name);
  assert.ok(adapter, `缺适配器 ${name}`);
  return adapter;
}

// 四个工具都要在表里，并且都能解析出可执行文件与参数。
test("四个工具都有内置适配", () => {
  for (const name of WANTED) {
    const adapter = mustAdapter(name);
    assert.ok(adapter.program.length > 0, `${name} 没有可执行文件`);
    assert.ok(adapter.args.some((a) => a === "{prompt}"), `${name} 参数模板里没有 {prompt}`);
    assert.ok(adapter.readSession, `${name} 没有读会话编号的正则`);
  }
});

// 每个适配器都要能续接。
test("每个适配器都有续接模板", () => {
  for (const name of WANTED) {
    const adapter = mustAdapter(name);
    assert.ok(adapter.resumeArgs, `${name} 没有续接模板`);
    assert.ok(adapter.resumeArgs.some((a) => a === "{resume}"), `${name} 续接模板里没有 {resume}`);
    assert.ok(adapter.resumeArgs.some((a) => a === "{prompt}"), `${name} 续接模板里没有 {prompt}`);
  }
});

// Windows 侧的适配器要带候选路径，Linux 侧的不带。
test("Windows 侧适配器带候选路径", () => {
  for (const name of ["workbuddy", "qoder", "trae"]) {
    const adapter = mustAdapter(name);
    assert.equal(adapter.type, "windows", `${name} 类型不对`);
    assert.ok(adapter.windowsPaths && adapter.windowsPaths.length > 0, `${name} 没有候选路径`);
  }
  const opencode = mustAdapter("opencode");
  assert.equal(opencode.type, "native", "opencode 应该是 native");
  assert.equal(opencode.windowsPaths, undefined, "opencode 不该有 Windows 候选路径");
});

// Electron 应用的脚本路径要在可执行文件旁边，并且给 Windows 形式。
test("CodeBuddy 的 cli.js 路径是 Windows 形式", () => {
  const resolved = resolveAgent("workbuddy", {});
  assert.equal(resolved.type, "windows");
  // 第一个参数必须是 cli.js 的 Windows 路径（electron 不认 /mnt/...）。
  assert.ok(resolved.args[0].endsWith("cli.js"), `第一参数不是 cli.js：${resolved.args[0]}`);
  assert.ok(resolved.args[0].includes(":"), `cli.js 路径不是 Windows 形式：${resolved.args[0]}`);
  assert.ok(resolved.args.includes("{prompt}"), "参数里没有 {prompt}");
});

// 续接模板也要带上 cli.js。
test("续接模板也带 cli.js", () => {
  const resolved = resolveAgent("workbuddy", {});
  assert.ok(resolved.resumeArgs, "没有续接模板");
  assert.ok(resolved.resumeArgs[0].endsWith("cli.js"));
  assert.ok(resolved.resumeArgs.includes("{resume}"), "续接模板里没有 {resume}");
});

// 占位符展开：提示词原样进去，空的续接参数要整个去掉。
test("占位符展开", () => {
  const args = expandArgs(["exec", "{prompt}", "--json"], "只回答：你好", null, "");
  assert.deepEqual(args, ["exec", "只回答：你好", "--json"]);

  const resumed = expandArgs(["exec", "{prompt}", "--json", "--resume", "{resume}"], "接着干", "s1", "");
  assert.deepEqual(resumed, ["exec", "接着干", "--json", "--resume", "s1"]);
});

// 没有续接会话时，{resume} 那个位置要消失，不能留空字符串。
test("没有续接会话时不留下空参数", () => {
  const args = expandArgs(["run", "{prompt}", "-s", "{resume}"], "干活", null);
  assert.deepEqual(args, ["run", "干活", "-s"]);
});

// 回复正文要从工具的机器可读输出里取出来。
// 这是踩过的坑：CodeBuddy 把回复包在 JSON 的 result 字段里，
// 直接在原始输出里找代码块会被转义过的引号绊住，回执就丢了。
test("从 CodeBuddy 的 JSON 输出里取回复正文", () => {
  const adapter = mustAdapter("workbuddy");
  assert.ok(adapter.readText, "CodeBuddy 适配器没有 readText");
  const output = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: '```agent-autoloop\n{"ask":[{"title":"选个颜色"}]}\n```',
    session_id: "s-1",
  });
  const text = adapter.readText(output);
  assert.ok(text.includes("agent-autoloop"), `正文没取出来：${text}`);
  assert.ok(text.includes('"title":"选个颜色"'), "正文里的引号被转义了");
});

// 取出来的正文要能真的解析成回执。
test("取出的正文能解析成回执", () => {
  const adapter = mustAdapter("workbuddy");
  const output = JSON.stringify({
    type: "result",
    result: '```agent-autoloop\n{"ask":[{"title":"选个颜色","options":["红","蓝"]}]}\n```',
  });
  const parsed = parseReceipt(adapter.readText!(output));
  assert.ok(parsed.receipt, "没解析出回执");
  assert.equal(parsed.receipt.ask.length, 1);
  assert.equal(parsed.receipt.ask[0].title, "选个颜色");
});

// Qoder 与 CodeBuddy 输出同构，正文也要从 result 字段取。
test("从 Qoder 的 JSON 输出里取回复正文", () => {
  const adapter = mustAdapter("qoder");
  assert.ok(adapter.readText, "qoder 适配器没有 readText");
  const output = JSON.stringify({
    type: "result",
    result: '```agent-autoloop\n{"ask":[{"title":"Qoder 选色","options":["红","蓝"]}]}\n```',
    session_id: "q-1",
  });
  const parsed = parseReceipt(adapter.readText!(output));
  assert.ok(parsed.receipt, "没解析出回执");
  assert.equal(parsed.receipt.ask[0].title, "Qoder 选色");
  assert.deepEqual(parsed.receipt.ask[0].options, ["红", "蓝"]);
});

// opencode 的 JSONL：正文在 part.text 里，要按顺序拼起来。
test("从 opencode 的 JSONL 里取回复正文", () => {
  const adapter = mustAdapter("opencode");
  assert.ok(adapter.readText, "opencode 适配器没有 readText");
  const output = [
    JSON.stringify({ type: "step_start", sessionID: "s-1" }),
    JSON.stringify({ type: "text", part: { type: "text", text: "第一段" } }),
    JSON.stringify({ type: "text", part: { type: "text", text: "第二段" } }),
    JSON.stringify({ type: "step_finish", sessionID: "s-1" }),
  ].join("\n");
  const text = adapter.readText(output);
  assert.ok(text.includes("第一段"), "第一段没了");
  assert.ok(text.includes("第二段"), "第二段没了");
});

// 自定义 program 的回落：没写 type 就按后缀猜。
test("自定义 program 按后缀猜类型", () => {
  const exe = resolveAgent("myagent", { program: "C:\\x\\foo.exe" });
  assert.equal(exe.type, "windows");
  assert.equal(exe.args.length, 0);

  const nateve = resolveAgent("myagent", { program: "my-cli" });
  assert.equal(nateve.type, "native");
});

// TRAE 走免登录自定义网关：密钥缺了就明确报出缺哪个环境变量；
// 另外三个始终可用。
test("TRAE 需要网关密钥环境变量，其余三个始终可用", () => {
  const trae = resolveAgent("trae", {});
  if (process.env.LAOJIAOGO_TRAE_GW_KEY) {
    assert.equal(trae.unavailable, undefined, "配了密钥 trae 应该可用");
  } else {
    assert.ok(trae.unavailable, "缺密钥时要标为不可用");
    assert.ok(
      trae.unavailable.includes("LAOJIAOGO_TRAE_GW_KEY"),
      `原因要写清缺哪个变量：${trae.unavailable}`,
    );
  }
  for (const name of ["workbuddy", "opencode", "qoder"]) {
    assert.equal(resolveAgent(name, {}).unavailable, undefined, `${name} 不该被标为不可用`);
  }
});

// TRAE 必须带 --disallowed-tool exec（去掉 type=custom 的工具），
// 并走自定义网关 provider（否则会撞企业版登录）。
test("TRAE 的参数走免登录网关并禁用 custom 工具", () => {
  const trae = resolveAgent("trae", {});
  const i = trae.args.indexOf("--disallowed-tool");
  assert.ok(i >= 0, "缺 --disallowed-tool");
  assert.equal(trae.args[i + 1], "exec", "--disallowed-tool 后面要跟 exec");
  assert.ok(trae.args.some((a) => a.includes("model_providers.")), "缺自定义网关 provider 配置");
  assert.ok(trae.args.some((a) => a.includes('wire_api="responses"')), "wire_api 必须是 responsese");
  assert.ok(trae.resumeArgs, "缺续接模板");
  assert.ok(trae.resumeArgs.includes("{resume}"), "续接模板缺 {resume}");
  assert.equal(trae.readSession, '"thread_id"\\s*:\\s*"([^"]+)"');
});

// TRAE 的 JSONL：thread.started 里是 thread_id，正文在 item.agent_message。
test("从 TRAE 的 JSONL 里取回复正文", () => {
  const adapter = mustAdapter("trae");
  assert.ok(adapter.readText, "trae 适配器没有 readText");
  const output = [
    JSON.stringify({ type: "thread.started", thread_id: "t-1" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "\n\nOK" } }),
    JSON.stringify({ type: "turn.completed", usage: {} }),
  ].join("\n");
  const text = adapter.readText(output);
  assert.ok(text.includes("OK"), `正文没取出来：${text}`);
});

// 路径互转。
test("Linux 与 Windows 路径互转", () => {
  assert.equal(toWindowsPath("/mnt/d/BotDir/LaojiaoGO"), "D:\\BotDir\\LaojiaoGO");
  assert.equal(toLinuxPath("D:\\BotDir\\LaojiaoGO"), "/mnt/d/BotDir/LaojiaoGO");
  assert.equal(toWindowsPath("/mnt/e/x"), "E:\\x");
  // 非 /mnt 的路径原样返回。
  assert.equal(toWindowsPath("/home/ubuntu/x"), "/home/ubuntu/x");
  assert.equal(toLinuxPath("/home/ubuntu/x"), "/home/ubuntu/x");
  // 来回走一遍还是一样的。
  const w = toWindowsPath("/mnt/c/Users/siuphua");
  assert.equal(toLinuxPath(w), "/mnt/c/Users/siuphua");
});
