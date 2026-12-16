/**
 * 工作流：一段「采集→…→发布」的多步编排。
 *
 * DSL 是本机的 JSON 文件（workflows/*.json），事件进不了这里——
 * 编排是指令，不是资料。编译出来的就是一条条普通规则，
 * 内核不用知道「工作流」的存在：第一步照触发条件派，后面每一步
 * 由 worker 在上一步跑完后发一条步骤事件，再由内核照规则派出去。
 *
 * 步骤事件类型是 `wf.<workflowId>.<stepId>.in`——类型里带工作流编号，
 * 不同工作流之间天然不串线。最后一步必须是 publish（发布动作），
 * 它不交回事件，链条到它为止。
 */
import { z } from "zod";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { TriggerSchema, parseRulesFile, type Rule, type RulesFile } from "@laojiaogo/contracts/rule.ts";

/** 一个步骤：要么交给 Agent（agent），要么做发布动作（publish）。 */
export const WorkflowStepSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/, "步骤 id 只能是小写字母、数字、中划线").max(60),
    kind: z.enum(["agent", "publish"]),
    /** agent 步骤：交给哪个已登记的 Agent。 */
    to: z.string().min(1).optional(),
    /** publish 步骤：用哪个发布通道（如 wechat-draft）。 */
    channel: z.string().min(1).optional(),
    /** agent 步骤的提示词；`{{payload.x}}` 会被换成事件资料，`{{output}}` 是上一步的产出。 */
    prompt: z.string().max(20_000).optional(),
    /** 接着上一步的会话继续（同一个 Agent 才有意义）。 */
    resume: z.boolean().default(false),
  })
  .strict();

export const WorkflowSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/, "工作流 id 只能是小写字母、数字、中划线").max(40),
    name: z.string().min(1).max(80),
    enabled: z.boolean().default(true),
    description: z.string().max(500).default(""),
    trigger: TriggerSchema,
    steps: z.array(WorkflowStepSchema).min(1).max(12),
  })
  .strict()
  .refine((wf) => wf.steps.every((step, i) => (i === wf.steps.length - 1) === (step.kind === "publish")), {
    message: "最后一步必须是 publish，且 publish 只能是最后一步",
  })
  .refine(
    (wf) => wf.steps.every((step) => (step.kind === "agent" ? step.to !== undefined && step.prompt !== undefined : step.channel !== undefined)),
    { message: "agent 步骤必须有 to 和 prompt；publish 步骤必须有 channel" },
  );

export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;
export type Workflow = z.infer<typeof WorkflowSchema>;

/** 校验一份工作流；写错了直接报错。 */
export function parseWorkflow(input: unknown): Workflow {
  const result = WorkflowSchema.safeParse(input);
  if (!result.success) {
    throw new Error(
      `工作流不合规：${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`,
    );
  }
  return result.data;
}

/** 读全部工作流文件；坏一个文件就整个报错——编排错误不该被吞掉。 */
export function loadWorkflows(dir: string): Workflow[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return names.map((name) => parseWorkflow(JSON.parse(readFileSync(join(dir, name), "utf8"))));
}

/** 步骤规则的固定命名：`wf:<workflowId>:<stepId>`。 */
export function stepRuleName(workflowId: string, stepId: string): string {
  return `wf:${workflowId}:${stepId}`;
}

/** 从规则名认出工作流步骤；不是步骤规则返回 null。 */
export function parseStepRuleName(name: string): { workflowId: string; stepId: string } | null {
  const match = /^wf:([a-z0-9-]+):([a-z0-9-]+)$/.exec(name);
  return match ? { workflowId: match[1], stepId: match[2] } : null;
}

/** 第 stepId 步的上一步完成事件的类型。 */
export function stepDoneType(workflowId: string, stepId: string): string {
  return `wf.${workflowId}.${stepId}.in`;
}

/**
 * 把工作流编译成规则。规则是普通规则：内核照旧「只收、只分、只派、只记」。
 *
 * - 第一步的触发条件就是工作流的 trigger。
 * - 后面每一步等上一步的步骤事件（source=agent）。
 * - publish 步骤编译成 `to = "publish:<channel>"`，worker 认得这个前缀。
 */
export function compileWorkflow(workflow: Workflow): Rule[] {
  return workflow.steps.map((step, index) => {
    const when =
      index === 0
        ? workflow.trigger
        : { source: "agent", types: [stepDoneType(workflow.id, step.id)] };
    return {
      name: stepRuleName(workflow.id, step.id),
      when,
      to: step.kind === "agent" ? step.to! : `publish:${step.channel}`,
      cwd: ".",
      prompt: step.prompt ?? "",
      parallel: 1,
      resume: step.resume,
    };
  });
}

/**
 * 读 rules.json + workflows/*.json，编译合并成一份规则集。
 * api 与 worker 都从这里拿规则——两边看到的必须一致。
 */
export function loadRulesWithWorkflows(rulesPath: string, workflowsDir: string): RulesFile {
  const base = parseRulesFile(JSON.parse(readFileSync(rulesPath, "utf8")));
  const rules = [...base.rules];
  for (const workflow of loadWorkflows(workflowsDir)) {
    if (workflow.enabled) rules.push(...compileWorkflow(workflow));
  }
  return { agents: base.agents, rules };
}

/**
 * 提示词模板展开：`{{payload.a.b}}` 换成事件资料里的值，`{{output}}` 是 `{{payload.output}}` 的简写。
 * 对象/数组转成 JSON 文本；没有的键原样保留——宁可让 Agent 看见占位符，也不能拿空值装成资料。
 */
export function expandPrompt(prompt: string, payload: Record<string, unknown>): string {
  const lookup = (path: string): string | null => {
    let value: unknown = payload;
    for (const key of path.split(".")) {
      if (value === null || typeof value !== "object") return null;
      value = (value as Record<string, unknown>)[key];
    }
    if (value === undefined || value === null) return null;
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  return prompt.replace(/\{\{\s*payload\.([a-zA-Z0-9_.]+)\s*\}\}/g, (_, path: string) => lookup(path) ?? `{{payload.${path}}}`)
    .replace(/\{\{\s*output\s*\}\}/g, (original) => lookup("output") ?? original);
}
