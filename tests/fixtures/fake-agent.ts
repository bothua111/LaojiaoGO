#!/usr/bin/env node
/**
 * 测试用的假 Agent：按环境变量交回不同的回执。
 *
 * 用来验证 worker 能正确解析回执并开出卡片，不用真的登录 codex。
 */
const mode = process.env.FAKE_AGENT_MODE ?? "ask";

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
};

process.stdout.write(outputs[mode] ?? outputs.plain);
process.exit(0);
