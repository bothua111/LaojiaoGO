/**
 * 规则契约：中台照规则决定「交给谁、在哪个目录、什么权限」。
 *
 * 规则只从本机的 rules.json 读，外部事件永远影响不了这些字段。
 */
import { z } from "zod";

/** 触发条件：定时或事件。二者只能有一个。 */
export const TriggerSchema = z.union([
  z.object({ cron: z.string().min(1) }).strict(),
  z
    .object({
      source: z.string().min(1),
      types: z.array(z.string().min(1)).min(1),
    })
    .strict(),
]);

/** 一条规则。 */
export const RuleSchema = z
  .object({
    name: z.string().min(1).max(80),
    when: TriggerSchema,
    /** 交给哪个已登记的 Agent。 */
    to: z.string().min(1),
    /** 在哪个目录执行；必须是本机路径，事件无法覆盖。 */
    cwd: z.string().min(1),
    prompt: z.string().min(1),
    /** 同一规则同时最多跑几轮。 */
    parallel: z.number().int().min(1).max(10).default(1),
    /** 是否接着上一轮的会话继续。 */
    resume: z.boolean().default(false),
  })
  .strict();

/**
 * Agent 跑在哪一侧。
 *
 * - `native`：Linux 原生 CLI，直接 spawn。
 * - `windows`：Windows 侧的 CLI，走 `cmd.exe /c` 桥接——WSL 里不能直接 exec `.cmd`。
 */
export const AgentTypeSchema = z.enum(["native", "windows"]);

/** 一个 Agent 怎么被调用。 */
export const AgentSchema = z
  .object({
    /**
     * 命令行。`{prompt}` 换成规则提示词，`{resume}` 换成要接着的会话，`{answers}` 换成回答。
     *
     * 写内置适配器名（见 `packages/kernel/src/agents.ts`）时会自动展开成对应命令行，
     * 这时不用写 program。
     */
    program: z.string().min(1).optional(),
    /** 跑在哪一侧。省略时按 program 猜：含 `.cmd` 或 `.exe` 就算 windows。 */
    type: AgentTypeSchema.optional(),
    /** 从输出里读出会话编号；没有就开新会话。 */
    readSession: z.string().min(1).optional(),
    /**
     * 从输出里取回复正文的方式：一个正则，第一个捕获组就是正文。
     *
     * 不配就把原始输出当正文。多数 CLI 会把正文包在 JSON 里，
     * 直接找原始输出会被转义过的引号绊住（回执就丢了）。
     */
    readText: z.string().min(1).optional(),
    /** 工作目录。Windows 侧 Agent 用它；省略就用规则的 cwd。 */
    cwd: z.string().min(1).optional(),
    /**
     * 鉴权方式。两条路互斥，不是主备。
     *
     * - `login`：走产品自己的账号登录（默认）。
     * - `gateway`：自带 API key + 自定义 base_url，绕开产品账号。
     */
    strategy: z.enum(["login", "gateway"]).optional(),
  })
  .strict();

export const RulesFileSchema = z
  .object({
    agents: z.record(z.string(), AgentSchema).default({}),
    rules: z.array(RuleSchema).default([]),
  })
  .strict();

export type Trigger = z.infer<typeof TriggerSchema>;
export type Rule = z.infer<typeof RuleSchema>;
export type Agent = z.infer<typeof AgentSchema>;
export type RulesFile = z.infer<typeof RulesFileSchema>;

/** 校验规则文件；写错了直接报错，不静默跳过。 */
export function parseRulesFile(input: unknown): RulesFile {
  const result = RulesFileSchema.safeParse(input);
  if (!result.success) {
    throw new Error(
      `规则文件不合规：${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`,
    );
  }
  return result.data;
}
