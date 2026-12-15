/**
 * 事件契约：外部世界（定时器、Webhook、HTTP 推送、人）送进中台的唯一入口形状。
 *
 * 安全约束（照 agent-autoloop 的「指令数据分离」）：
 * 事件只能携带「资料」，不能携带「指令」。方向、目录、权限这类决定交给中台的规则，
 * 事件里出现 cwd / agent / access 一律拒收。
 */
import { z } from "zod";

/** 事件来源：谁把这件事变成了一条事件。 */
export const EventSourceSchema = z.enum(["cron", "http", "github", "manual", "agent", "card"]);

/** 事件类型：`issues.opened`、`cron.tick` 这类点分命名。 */
export const EventTypeSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(\.[a-z0-9-]+)*$/, "事件类型只能是小写字母、数字、点号");

/** 事件载荷：只放资料，键名自由，值必须是可序列化的基础类型。 */
export const EventPayloadSchema = z.record(z.string(), z.unknown());

/** 未经校验的原始事件。 */
export const RawEventSchema = z
  .object({
    source: EventSourceSchema,
    type: EventTypeSchema,
    /** 用于去重与合并：同一对象的新消息会并进同一件事。 */
    subject: z.string().min(1).max(200),
    payload: EventPayloadSchema.default({}),
  })
  .strict();

export type EventSource = z.infer<typeof EventSourceSchema>;
export type EventType = z.infer<typeof EventTypeSchema>;
export type RawEvent = z.infer<typeof RawEventSchema>;

/** 中台内部的事件编号，单调递增。 */
export type EventId = number;

/** 校验一条原始事件；不合规直接抛错，不做兜底。 */
export function parseRawEvent(input: unknown): RawEvent {
  const result = RawEventSchema.safeParse(input);
  if (!result.success) {
    throw new Error(`事件不合规：${result.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
  }
  return result.data;
}
