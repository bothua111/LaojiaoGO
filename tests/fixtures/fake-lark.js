#!/usr/bin/env node
/**
 * 假 lark-cli：在没有真飞书应用时验证整条链路。
 *
 * 它模拟 lark-cli 的四个关键行为：
 * - `im +messages-send` 记下发了什么，回一个 message_id（同一个幂等键只发一次）
 * - `im messages patch` 记下改了哪条
 * - `event consume` 从一个文件里读事件行，逐行吐出来，文件后来写的也吐
 * - `auth status` 回一个 open_id
 *
 * 用法：
 *   FAKE_LARK_STATE=<状态文件> FAKE_LARK_EVENTS=<事件文件> node fake-lark.js <命令...>
 *
 * 真实的 lark-cli 只有一套；这里只学它对外的样子，够验我们的通道就行。
 */
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const statePath = process.env.FAKE_LARK_STATE ?? "/tmp/fake-lark-state.json";
const eventsPath = process.env.FAKE_LARK_EVENTS ?? "/tmp/fake-lark-events.jsonl";

/** 读状态。 */
function readState() {
  if (!existsSync(statePath)) return { sent: [], patched: [] };
  try {
    return JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return { sent: [], patched: [] };
  }
}

/** 写状态。 */
function writeState(state) {
  writeFileSync(statePath, JSON.stringify(state, null, 2));
}

/** 把一行写进日志（测试脚本好检查）。 */
function log(line) {
  appendFileSync(statePath + ".log", line + "\n");
}

const state = readState();

/** 发消息。 */
function sendMessage() {
  const contentIndex = args.indexOf("--content");
  const keyIndex = args.indexOf("--idempotency-key");
  const content = contentIndex >= 0 ? args[contentIndex + 1] : "";
  const key = keyIndex >= 0 ? args[keyIndex + 1] : "";

  // 幂等：同一个键只发一次，回报同一个 message_id。
  const existing = state.sent.find((s) => s.key === key);
  if (existing) {
    process.stdout.write(JSON.stringify({ ok: true, data: { message_id: existing.messageId } }) + "\n");
    return;
  }
  const messageId = `om_fake_${state.sent.length + 1}`;
  state.sent.push({ key, messageId, content, at: Date.now() });
  writeState(state);
  log(`SEND ${key} ${messageId}`);
  process.stdout.write(JSON.stringify({ ok: true, data: { message_id: messageId } }) + "\n");
}

/** 改消息。 */
function patchMessage() {
  const idIndex = args.indexOf("--message-id");
  const messageId = idIndex >= 0 ? args[idIndex + 1] : "";
  const dataIndex = args.indexOf("--data");
  let content = "";
  if (dataIndex >= 0) {
    const arg = args[dataIndex + 1];
    content = arg === "-" ? readFileSync(0, "utf8") : arg;
  }
  state.patched.push({ messageId, content, at: Date.now() });
  writeState(state);
  log(`PATCH ${messageId}`);
  process.stdout.write(JSON.stringify({ ok: true, data: {} }) + "\n");
}

/** 长连接：吐事件行，文件后来写的也吐。 */
function consumeEvents() {
  if (existsSync(eventsPath)) {
    for (const line of readFileSync(eventsPath, "utf8").split("\n")) {
      if (line.trim()) process.stdout.write(line + "\n");
    }
  }
  let offset = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8").length : 0;
  setInterval(() => {
    if (!existsSync(eventsPath)) return;
    const text = readFileSync(eventsPath, "utf8");
    if (text.length <= offset) return;
    const chunk = text.slice(offset);
    offset = text.length;
    for (const line of chunk.split("\n")) {
      if (line.trim()) process.stdout.write(line + "\n");
    }
  }, 500);
  // stdin 必须保持打开：真 lark-cli 在 stdin 关闭时结束无界消耗。
  process.stdin.resume();
}

if (args[0] === "im" && args[1] === "+messages-send") {
  sendMessage();
} else if (args[0] === "im" && args[1] === "messages" && args[2] === "patch") {
  patchMessage();
} else if (args[0] === "event" && args[1] === "consume") {
  consumeEvents();
} else if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(
    JSON.stringify({
      ok: true,
      identities: { user: { openId: process.env.FAKE_LARK_OPEN_ID ?? "ou_test" } },
    }) + "\n",
  );
} else {
  process.stderr.write(`假 lark-cli 不认识这个命令：${args.join(" ")}\n`);
  process.exit(1);
}
