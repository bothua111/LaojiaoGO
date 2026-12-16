import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { listenLark } from "@laojiaogo/kernel/feishu-cli.ts";

/**
 * 飞书长连接监听。
 *
 * 这里防的失败方式：
 * - **长连接断了不再重开**：飞书那边抖动一次、网络闪断，监听就永远没了，
 *   卡片点击再也收不到。所以断了必须重开。
 * - **stdin 断了长连接跟着断**：真 lark-cli 明确说「stdin closed — shutting down.
 *   consume treats stdin EOF as exit signal」。所以要保证 stdin 一直是开的。
 * - 停掉之后不该再重开（否则进程退不掉）。
 */
const FAKE_STDIN_EXIT = fileURLToPath(
  new URL("./fixtures/fake-lark-stdin-exit.js", import.meta.url),
);

/** 等多久（毫秒）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 假 CLI 一收到 stdin EOF 就退出（跟真 lark-cli 一样），
 * 并留个标记文件 —— 标记出现就说明 stdin 断了。
 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "laojiaogo-listen-"));
  const eventsPath = join(dir, "events.jsonl");
  const markerPath = join(dir, "stdin-closed");
  writeFileSync(eventsPath, "");
  const previous = { ...process.env };
  process.env.FAKE_LARK_EVENTS = eventsPath;
  process.env.FAKE_LARK_STDIN_CLOSED = markerPath;
  return {
    markerPath,
    restore() {
      process.env.FAKE_LARK_EVENTS = previous.FAKE_LARK_EVENTS;
      process.env.FAKE_LARK_STDIN_CLOSED = previous.FAKE_LARK_STDIN_CLOSED;
    },
  };
}

/** stdin 一直是开的：长连接不该因为 EOF 而断。 */
test("长连接不会因为 stdin 关闭而断掉", async () => {
  const fx = setup();
  const handle = listenLark(
    process.execPath,
    {
      onLine() {
        /* 不关心内容 */
      },
      onRestart() {
        /* 不关心重开 */
      },
    },
    undefined,
    [FAKE_STDIN_EXIT],
  );

  try {
    await sleep(2000);
    assert.equal(
      existsSync(fx.markerPath),
      false,
      "stdin 被关了：lark-cli 一收到 EOF 就退出，长连接跟着断",
    );
  } finally {
    handle.stop();
    fx.restore();
  }
});

/** 长连接断了要重开：不然一次抖动就再也收不到点击。 */
test("长连接断了会重开", async () => {
  const fx = setup();
  // 假 CLI 起来 300 毫秒就自己退出，模拟长连接断了。
  process.env.FAKE_LARK_EXIT_AFTER_MS = "300";
  let restarts = 0;
  const handle = listenLark(
    process.execPath,
    {
      onLine() {
        /* 不关心内容 */
      },
      onRestart() {
        restarts += 1;
      },
    },
    undefined,
    [FAKE_STDIN_EXIT],
  );

  try {
    // 重开的间隔是 10 秒，太长；这里只要看到「通知过要重开」就算数。
    await sleep(1200);
    assert.ok(restarts >= 1, `断了就该重开：只重开了 ${restarts} 次`);
  } finally {
    handle.stop();
    delete process.env.FAKE_LARK_EXIT_AFTER_MS;
    fx.restore();
  }
});

/** 停掉之后不该再重开（否则进程退不掉）。 */
test("停掉之后不再重开", async () => {
  const fx = setup();
  let restarts = 0;
  const handle = listenLark(
    process.execPath,
    {
      onLine() {
        /* 不关心内容 */
      },
      onRestart() {
        restarts += 1;
      },
    },
    undefined,
    [FAKE_STDIN_EXIT],
  );

  handle.stop();
  await sleep(500);
  assert.equal(restarts, 0, "停掉之后不该再重开");
  fx.restore();
});

/** 收到的事件行要交给回调。 */
test("事件行交给回调", async () => {
  const dir = mkdtempSync(join(tmpdir(), "laojiaogo-listen-"));
  const eventsPath = join(dir, "events.jsonl");
  writeFileSync(eventsPath, '{"action_value":"{\\"card\\":1}"}\n');

  const previous = process.env.FAKE_LARK_EVENTS;
  process.env.FAKE_LARK_EVENTS = eventsPath;

  const lines: string[] = [];
  const handle = listenLark(
    process.execPath,
    {
      onLine(line) {
        lines.push(line);
      },
      onRestart() {
        /* 不关心重开 */
      },
    },
    undefined,
    [FAKE_STDIN_EXIT],
  );

  try {
    await sleep(1200);
    assert.ok(
      lines.some((l) => l.includes("action_value")),
      `没收到事件行：${JSON.stringify(lines)}`,
    );
  } finally {
    handle.stop();
    process.env.FAKE_LARK_EVENTS = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
