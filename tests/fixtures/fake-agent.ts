#!/usr/bin/env node
/**
 * 测试用的假 Agent：按环境变量交回不同的回执。
 *
 * 用来验证 worker 能正确解析回执并开出卡片，不用真的登录 codex。
 *
 * 它也模拟真实 Agent 的会话行为：
 * - 第一次跑输出一个会话号
 * - 带着 {resume} 跑时输出同一个会话号（说明会话接上了）
 * - 收到 {answers} 时说明收到了回答
 */
const mode = process.env.FAKE_AGENT_MODE ?? "ask";
const resume = process.env.LAOJIAOGO_RESUME ?? "";
const gotAnswers = process.env.LAOJIAOGO_ANSWERS ?? "";
const session = resume || "sess-fake-1";

// 收到回答就收工，不再重复提问——真实 Agent 收到答案后应该把事做完。
const effective = gotAnswers ? (mode === "ask" ? "done" : mode) : mode;

const outputs: Record<string, string> = {
  ask: [
    "需要你决定发货方式。",
    "",
    "```agent-autoloop",
    '{ "ask": [{ "title": "怎么发货", "text": "两种方式今天都能发出", "options": ["快递", "自提"], "recommend": 0, "key": "ship" }] }',
    "```",
  ].join("\n"),
  notice: ["事情办完了。", "", "```agent-autoloop", '{ "notice": [{ "title": "本周清理完成", "text": "删了 12 个旧分支" }] }', "```"].join(
    "\n",
  ),
  plain: ["就是一句话，没有回执。"].join("\n"),
  done: ["收到，接着干完了。"].join("\n"),
};

process.stdout.write(outputs[effective] ?? outputs.plain);
process.stdout.write(`\nSESSION=${session}\n`);
if (gotAnswers) process.stdout.write(`ANSWERS=${gotAnswers}\n`);
process.exit(0);
