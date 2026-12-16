#!/usr/bin/env node
/**
 * 假 lark-cli：模拟「长连接会断」的情况。
 *
 * 真 lark-cli 有两个特点：
 * 1. 把 stdin 的 EOF 当退出信号（「stdin closed — shutting down」）
 * 2. 长连接随时可能断（网络闪断、飞书那边重启）
 *
 * 这个假 CLI 两种都能模拟：
 * - `FAKE_LARK_EXIT_AFTER_MS=<毫秒>`：起来这么久就自己退出（模拟长连接断了）
 * - `FAKE_LARK_STDIN_CLOSED=<标记文件>`：stdin 断开时写这个
 *
 * 环境变量：
 *   FAKE_LARK_EVENTS=<事件文件>        事件从这儿读
 *   FAKE_LARK_STDIN_CLOSED=<标记文件>  stdin 断开时写这个
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const eventsPath = process.env.FAKE_LARK_EVENTS ?? "/tmp/fake-lark-events.jsonl";
const exitAfter = Number(process.env.FAKE_LARK_EXIT_AFTER_MS ?? 0);

if (args[0] === "event" && args[1] === "consume") {
  if (existsSync(eventsPath)) {
    for (const line of readFileSync(eventsPath, "utf8").split("\n")) {
      if (line.trim()) process.stdout.write(line + "\n");
    }
  }

  // 模拟长连接断了：到点就退出。
  if (exitAfter > 0) {
    setTimeout(() => {
      process.stderr.write("[event] connection lost\n");
      process.exit(1);
    }, exitAfter);
  }

  // stdin 一 EOF 也退出（跟真 lark-cli 一样）。
  const markClosed = () => {
    const marker = process.env.FAKE_LARK_STDIN_CLOSED;
    if (marker) {
      try {
        writeFileSync(marker, "closed");
      } catch {
        /* 标记写不进去就算了 */
      }
    }
    process.stderr.write("[event] stdin closed — shutting down\n");
    process.exit(0);
  };
  process.stdin.on("end", markClosed);
  process.stdin.on("close", markClosed);
  process.stdin.resume();
} else {
  process.stderr.write(`假 lark-cli 不认识这个命令：${args.join(" ")}\n`);
  process.exit(1);
}
