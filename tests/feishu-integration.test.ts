import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { feishuChannel } from "@laojiaogo/kernel/feishu-channel.ts";
import { renderCard, type FeishuCardSource } from "@laojiaogo/kernel/feishu.ts";

/**
 * 飞书通道的整条链路（用假 lark-cli）。
 *
 * 这里防的失败方式：
 * - 送出去的消息没有幂等键：重发就多出一条，卡片变两张
 * - 送出去的消息没有回调值：点了按钮不知道是哪张卡
 * - 卡片结算后没有更新：飞书里还显示着能点的按钮，点了会重复回答
 * - 改了消息之后没回报凭据：worker 重启就不知道该改哪条
 *
 * 真 lark-cli 只有一套，所以这里学它对外的样子（tests/fixtures/fake-lark.js）。
 */
const FAKE = fileURLToPath(new URL("./fixtures/fake-lark.js", import.meta.url));

/** 一张开着的提问卡。 */
function askCard(overrides: Partial<FeishuCardSource> = {}): FeishuCardSource {
  return {
    id: 3,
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
    link: "http://127.0.0.1:3101/c/3/1000/cred",
    ...overrides,
  };
}

/** 建一个跑在假 lark-cli 上的通道，外加它的状态文件与事件文件。 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "laojiaogo-feishu-"));
  const statePath = join(dir, "state.json");
  const eventsPath = join(dir, "events.jsonl");
  writeFileSync(statePath, JSON.stringify({ sent: [], patched: [] }));
  writeFileSync(eventsPath, "");
  const channel = feishuChannel({
    program: process.execPath,
    prefixArgs: [FAKE],
    user: "ou_test",
  });
  // 假 CLI 从环境变量读路径，这里通过包装 spawn 传下去。
  const previous = { ...process.env };
  process.env.FAKE_LARK_STATE = statePath;
  process.env.FAKE_LARK_EVENTS = eventsPath;
  const restore = () => {
    process.env.FAKE_LARK_STATE = previous.FAKE_LARK_STATE;
    process.env.FAKE_LARK_EVENTS = previous.FAKE_LARK_EVENTS;
  };
  return {
    channel,
    statePath,
    eventsPath,
    restore,
    state: () => JSON.parse(readFileSync(statePath, "utf8")) as {
      sent: { key: string; messageId: string; content: string }[];
      patched: { messageId: string; content: string }[];
    },
  };
}

// 送出去的消息带着幂等键，回调值里有卡片编号。
test("送出的卡片带着幂等键和回调值", async () => {
  const fx = setup();
  try {
    const ref = await fx.channel.send({ card: askCard() });
    assert.ok(ref, "要回报消息编号");
    const sent = fx.state().sent;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].key, "laojiaogo-card-3", "幂等键只带卡片编号");
    const parsed = JSON.parse(sent[0].content) as {
      body: { elements: { behaviors?: { value?: unknown }[] }[] };
    };
    const values = parsed.body.elements.flatMap((el) => el.behaviors ?? []).map((b) => b.value);
    assert.deepEqual(values, [
      { card: 3, choice: 0 },
      { card: 3, choice: 1 },
    ]);
  } finally {
    fx.restore();
  }
});

// 同一个键再送一次，还是同一条消息（不会多出一条）。
test("同一个幂等键不会多出一条消息", async () => {
  const fx = setup();
  try {
    const first = await fx.channel.send({ card: askCard() });
    const second = await fx.channel.send({ card: askCard() });
    assert.equal(first, second, "两次要回报同一个编号");
    assert.equal(fx.state().sent.length, 1, "只应该发出一条");
  } finally {
    fx.restore();
  }
});

// 结算后的卡片再送时，走「改那条消息」的路。
test("结算后改那条消息而不是新发一条", async () => {
  const fx = setup();
  try {
    const ref = await fx.channel.send({ card: askCard() });
    await fx.channel.send({ card: askCard({ state: "decided", choice: 1 }), ref });
    assert.equal(fx.state().sent.length, 1, "不该多发一条");
    assert.equal(fx.state().patched.length, 1, "应该改那一条");
    assert.equal(fx.state().patched[0].messageId, ref);
    // 改完的内容里没有能点的按钮了。
    // patch 的请求体是 {"content":"<卡片 JSON 字符串>"}，要剥两层。
    const outer = JSON.parse(fx.state().patched[0].content) as { content: string };
    const patched = JSON.parse(outer.content) as {
      body: { elements: { behaviors?: unknown[] }[] };
    };
    const hasCallback = patched.body.elements.some((el) => (el.behaviors ?? []).length > 0);
    assert.equal(hasCallback, false, "结算后的卡片不该还有能点的东西");
  } finally {
    fx.restore();
  }
});

// 渲染出来的卡片 JSON 是 Card 2.0。
test("渲染出来的是 Card JSON 2.0", () => {
  const card = renderCard(askCard());
  assert.equal(card.schema, "2.0");
  assert.ok(card.header, "要有头");
  assert.equal(card.header.title.content, "选个颜色");
  assert.equal(card.header.template, "blue", "开着的卡片是蓝的");
});
