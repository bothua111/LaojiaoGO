/**
 * 内置 Agent 适配器：几个常用命令行 Agent 的调用方式。
 *
 * 写在这里而不是让用户自己拼命令行，是因为每个工具的 headless 参数、
 * 会话续接方式、输出格式都不一样，写错了很难排查。
 *
 * 每条适配都是实测过的（2026-12-15），参数照抄下面注释里的原文。
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Agent } from "@laojiaogo/contracts/rule.ts";
import { toLinuxPath, toWindowsPath } from "./windows-bridge.ts";

/** 一个内置适配器。 */
export type AgentAdapter = {
  /** 适配器名，规则里写这个名就能用。 */
  name: string;
  /** 跑在哪一侧。 */
  type: "native" | "windows";
  /** 可执行文件。Windows 侧是 Linux 形式（`/mnt/...`），native 侧是命令名。 */
  program: string;
  /**
   * 可执行文件旁边的脚本（相对 `program` 所在目录）。
   * Electron 应用靠这个跑 CLI，传给程序时是 Windows 形式。
   */
  script?: string;
  /** 新会话的参数模板。 */
  args: string[];
  /** 续接会话的参数模板。 */
  resumeArgs?: string[];
  /** 从输出里读出会话编号的正则；第一个捕获组是编号。 */
  readSession?: string;
  /**
   * 从输出里取回复正文的函数。
   *
   * 为什么要单独取：这些工具的机器可读输出把回复包在 JSON 里，
   * 直接拿原始输出找回执代码块会找不到（引号被转义了）。
   */
  readText?: (output: string) => string;
  /** 额外环境变量（electron 需要 ELECTRON_RUN_AS_NODE）。 */
  env?: Record<string, string>;
  /** Windows 侧可执行文件的候选位置（Windows 形式），按顺序找第一个存在的。 */
  windowsPaths?: string[];
  /**
   * 用不了的原因；写了它 worker 就不尝试启动，直接把原因回给你。
   *
   * 留着适配器是为了以后能用，但比「装了却跑不起来然后挂住」清楚。
   */
  unavailable?: string;
};

/**
 * 从一段 JSON 里取字符串字段。
 *
 * 这些工具的输出是一行一个 JSON（JSONL）或者一个 JSON 对象，
 * 回复正文被包在字段里，直接找代码块会被转义过的引号绊住。
 */
function jsonStringField(output: string, field: string): string | null {
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const value = parsed[field];
      if (typeof value === "string") return value;
    } catch {
      // 不是完整 JSON 行，跳过。
    }
  }
  return null;
}

/**
 * Claude Code 系的 JSON 输出：{"type":"result","result":"回复正文","session_id":"..."}
 *
 * CodeBuddy 和 Qoder 都是这个形状。
 */
function readResultText(output: string): string {
  return jsonStringField(output, "result") ?? output;
}

/**
 * opencode 的 JSONL 输出：每行一个事件，正文在 `part.text` 里。
 */
function readOpencodeText(output: string): string {
  const parts: string[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as { type?: string; part?: { type?: string; text?: string } };
      if (parsed.type === "text" && parsed.part?.type === "text" && parsed.part.text) {
        parts.push(parsed.part.text);
      }
    } catch {
      // 不是完整 JSON 行，跳过。
    }
  }
  return parts.length > 0 ? parts.join("\n") : output;
}

/**
 * 内置适配器表。
 *
 * 注意：传给 Windows 程序的路径型参数必须写 Windows 形式——
 * electron 收到 `/mnt/e/...` 会拼成 `D:\mnt\e\...`。
 */
export const ADAPTERS: AgentAdapter[] = [
  {
    // 实测：`buddycn --cli --print "提示词" --output-format json`
    // 输出：{"type":"result","subtype":"success","is_error":false,
    //        "result":"...","session_id":"...","agent_mode":"craft"}
    // 续接：`--resume <session-id>`
    name: "workbuddy",
    type: "windows",
    program: "/mnt/e/Users/siuphua/AppData/Local/Programs/CodeBuddy CN/CodeBuddy CN.exe",
    windowsPaths: [
      "E:\\Users\\siuphua\\AppData\\Local\\Programs\\CodeBuddy CN\\CodeBuddy CN.exe",
      "C:\\Users\\siuphua\\AppData\\Local\\Programs\\CodeBuddy CN\\CodeBuddy CN.exe",
    ],
    // buddycn.cmd 就是跑 electron + 这个 cli.js
    script: "resources\\app\\out\\cli.js",
    args: ["--cli", "--print", "{prompt}", "--output-format", "json"],
    resumeArgs: ["--cli", "--print", "{prompt}", "--output-format", "json", "--resume", "{resume}"],
    readSession: '"session_id"\\s*:\\s*"([^"]+)"',
    readText: readResultText,
    // 不设这个变量 electron 会开窗口，然后什么都不输出就退出。
    env: { ELECTRON_RUN_AS_NODE: "1" },
  },
  {
    name: "codebuddy",
    type: "windows",
    program: "/mnt/e/Users/siuphua/AppData/Local/Programs/CodeBuddy CN/CodeBuddy CN.exe",
    windowsPaths: [
      "E:\\Users\\siuphua\\AppData\\Local\\Programs\\CodeBuddy CN\\CodeBuddy CN.exe",
      "C:\\Users\\siuphua\\AppData\\Local\\Programs\\CodeBuddy CN\\CodeBuddy CN.exe",
    ],
    script: "resources\\app\\out\\cli.js",
    args: ["--cli", "--print", "{prompt}", "--output-format", "json"],
    resumeArgs: ["--cli", "--print", "{prompt}", "--output-format", "json", "--resume", "{resume}"],
    readSession: '"session_id"\\s*:\\s*"([^"]+)"',
    readText: readResultText,
    env: { ELECTRON_RUN_AS_NODE: "1" },
  },
  {
    // 实测：`opencode run "提示词" --format json`
    // 输出是 JSONL，每行一个事件，sessionID 字段是驼峰。
    // 续接用 `-s <id>`。
    name: "opencode",
    type: "native",
    program: "opencode",
    args: ["run", "{prompt}", "--format", "json"],
    resumeArgs: ["run", "{prompt}", "--format", "json", "-s", "{resume}"],
    readSession: '"sessionID"\\s*:\\s*"([^"]+)"',
    readText: readOpencodeText,
  },
  {
    // 实测（已登录）：`qoderclicn -p "提示词" --output-format json`
    // 输出与 CodeBuddy 同构：{"type":"result","result":"正文","session_id":"..."}
    // 续接 `-r <id>` 实测有效，返回同一个 session_id。
    name: "qoder",
    type: "windows",
    program: "/mnt/c/Users/siuphua/.qoder-cn/bin/qoderclicn/qoderclicn.exe",
    windowsPaths: [
      "C:\\Users\\siuphua\\.qoder-cn\\bin\\qoderclicn\\qoderclicn.exe",
      "C:\\Users\\siuphua\\.qoder\\bin\\qoderclicn.exe",
    ],
    args: ["-p", "{prompt}", "--output-format", "json"],
    resumeArgs: ["-p", "{prompt}", "--output-format", "json", "-r", "{resume}"],
    readSession: '"session_id"\\s*:\\s*"([^"]+)"',
    readText: readResultText,
  },
  {
    // 实测：`traecli exec "提示词" --json`，续接 `traecli exec resume <id> "提示词"`
    // 注意：TRAE CLI 2.0 的 `-p` 短参被 `--profile` 占用，别用。
    //
    // 但**本机这个账号用不了**：TRAE CLI 只接受企业版（ToB）账号登录，
    // 个人版走 `console.enterprise.trae.cn` 会被判「飞书个人版暂不支持使用」。
    // `login --from-app` 这个构建也不支持；`TRAECLI_HOST` 改不动入口。
    // 参数是按 `--help` 写的，等有企业版账号后需要实测确认 session 字段名。
    name: "trae",
    type: "windows",
    program: "/mnt/c/Users/siuphua/AppData/Local/Programs/TraeCLI/bin/traex.exe",
    windowsPaths: [
      "C:\\Users\\siuphua\\AppData\\Local\\Programs\\TraeCLI\\bin\\traex.exe",
      "C:\\Users\\siuphua\\AppData\\Local\\Programs\\TRAE CN\\bin\\traecli.exe",
    ],
    args: ["exec", "{prompt}", "--json", "--skip-git-repo-check"],
    resumeArgs: ["exec", "resume", "{resume}", "{prompt}", "--json", "--skip-git-repo-check"],
    readSession: '"(?:session_id|sessionId|sessionID)"\\s*:\\s*"([^"]+)"',
    unavailable:
      "TRAE CLI 只支持企业版（ToB）账号：登录强制走 console.enterprise.trae.cn，" +
      "个人版账号会被判「飞书个人版暂不支持使用」。要用它需要企业版账号 + PAT。",
  },
];

/** 按名字找适配器。 */
export function adapterNamed(name: string): AgentAdapter | undefined {
  return ADAPTERS.find((a) => a.name === name);
}

/**
 * 找一个 Windows 可执行文件的实际位置。
 *
 * 候选全都不在就返回原来的默认值——报错留给运行期，
 * 这里不替用户做「装没装」的判断。
 */
export function resolveProgram(adapter: AgentAdapter): string {
  if (!adapter.windowsPaths) return adapter.program;
  for (const candidate of adapter.windowsPaths) {
    const linux = toLinuxPath(candidate);
    if (existsSync(linux)) return linux;
  }
  return adapter.program;
}

/**
 * 把规则里的 agent 配置展开成可执行的信息。
 *
 * 规则里可以直接写适配器名当 program（`"program": "workbuddy"`），
 * 也可以写完整命令行。前者更不容易写错。
 */
export function resolveAgent(
  name: string,
  agent: Agent,
): {
  type: "native" | "windows";
  program: string;
  args: string[];
  resumeArgs?: string[];
  readSession?: string;
  readText?: (output: string) => string;
  env?: Record<string, string>;
  unavailable?: string;
} {
  const named = adapterNamed(name) ?? adapterNamed(agent.program ?? "");
  if (named) {
    const program = resolveProgram(named);
    // Electron 应用的脚本路径：在可执行文件旁边，转成 Windows 形式（electron 不认 /mnt/...）。
    const script = named.script
      ? toWindowsPath(join(dirname(program), named.script.replace(/\\/g, "/")))
      : null;
    return {
      type: named.type,
      program,
      args: script ? [script, ...named.args] : named.args,
      resumeArgs: named.resumeArgs
        ? script
          ? [script, ...named.resumeArgs]
          : named.resumeArgs
        : undefined,
      readSession: named.readSession,
      readText: named.readText,
      env: named.env,
      unavailable: named.unavailable,
    };
  }
  const program = agent.program ?? "";
  // 没写 type 就按 program 猜：Windows 的可执行文件后缀。
  const type = agent.type ?? (/\.(cmd|exe|bat)$/i.test(program) ? "windows" : "native");
  // 自定义 program 只有一个字符串：整条当可执行文件，参数由调用方给。
  return { type, program, args: [], readSession: agent.readSession };
}

/**
 * 展开参数模板。
 *
 * `{prompt}` 换成提示词，`{resume}` 换成要接着的会话（没有就整个去掉，
 * 免得命令行里出现空的 `""`），`{answers}` 换成回答。
 */
export function expandArgs(
  template: string[],
  prompt: string,
  resume?: string | null,
  answers?: string,
): string[] {
  return template
    .map((part) => {
      if (part === "{prompt}") return prompt;
      if (part === "{resume}") return resume ?? "";
      if (part === "{answers}") return answers ?? "";
      return part;
    })
    .filter((part) => part !== "");
}
