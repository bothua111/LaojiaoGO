/**
 * 飞书通道：把卡片送进飞书，并把飞书里的点击变回一次回答。
 *
 * 走官方 `lark-cli`：它拿着应用的凭据，长连接把点击带回来，
 * 所以这台机器不需要公网地址（照 agent-autoloop 的 `plugins/feishu`）。
 *
 * 与 agent-autoloop 的差别：那边是 hub 拉模式（通道自己去 hub 要卡片），
 * 我们是 worker 推模式（内核开卡片，通道负责送）。所以：
 * - 送达由内核触发，通道只管送
 * - 收点击由通道的常驻长连接负责，收到后交给内核裁决
 */
import { idempotencyKey, parseAction, renderCard, type FeishuCardSource } from "./feishu.ts";
import { lark, listenLark, type LarkListenHandle } from "./feishu-cli.ts";

/** 飞书通道的配置。 */
export type FeishuChannelConfig = {
  /** lark-cli 的可执行文件。 */
  program?: string;
  /**
   * 可执行文件的前置参数。
   *
   * 例如 CLI 是个脚本：`program` 是 node，`prefixArgs` 是那个脚本的路径。
   */
  prefixArgs?: string[];
  /** 收件人（飞书的 open_id）。不填就用 lark-cli 自己登录的那个。 */
  user?: string;
};

/** 通道收到的一张要送的卡片。 */
export type FeishuDelivery = {
  card: FeishuCardSource;
  /** 上一轮送达拿到的消息编号；有它就改那条消息，没有就新发一条。 */
  ref?: string | null;
};

/**
 * 飞书通道。
 *
 * `send` 送出或更新一张卡片，返回消息编号（凭据）。
 * `listen` 常驻收点击；收到就调 `onAnswer`。
 */
export type FeishuChannel = {
  name: string;
  send(delivery: FeishuDelivery): Promise<string>;
  listen(onAnswer: (answer: FeishuAnswerLike) => void): LarkListenHandle;
};

/** 收点击后交给内核的东西。 */
export type FeishuAnswerLike = {
  card: number;
  choice: number | null;
  text: string | null;
  by: string;
  ref: string | null;
};

/** 建一个飞书通道。 */
export function feishuChannel(config: FeishuChannelConfig = {}): FeishuChannel {
  const program = config.program ?? "lark-cli";
  const prefixArgs = config.prefixArgs ?? [];
  let owner = config.user ?? "";

  /** 取收件人。没配就问 lark-cli 自己登录的是谁。 */
  const resolveOwner = async (): Promise<string> => {
    if (owner) return owner;
    const status = await lark(program, ["auth", "status"], "", prefixArgs);
    const identities = (status as any)?.identities?.user?.openId;
    if (typeof identities !== "string" || !identities) {
      throw new Error("飞书通道要在配置里写 user，或者先 lark-cli auth login");
    }
    owner = identities;
    return owner;
  };

  const sendMessage = async (key: string, content: string): Promise<string> => {
    const to = await resolveOwner();
    const result = await lark(
      program,
      [
        "im",
        "+messages-send",
        "--user-id",
        to,
        "--as",
        "bot",
        "--msg-type",
        "interactive",
        "--idempotency-key",
        key,
        "--content",
        content,
      ],
      "",
      prefixArgs,
    );
    const messageId = (result as any)?.data?.message_id;
    if (typeof messageId !== "string" || !messageId) {
      throw new Error("飞书通道：发送成功但没拿到消息编号");
    }
    return messageId;
  };

  const patchMessage = async (ref: string, content: string): Promise<void> => {
    await lark(
      program,
      ["im", "messages", "patch", "--message-id", ref, "--as", "bot", "--data", "-"],
      JSON.stringify({ content }),
      prefixArgs,
    );
  };

  return {
    name: "feishu",

    async send({ card, ref }): Promise<string> {
      const content = JSON.stringify(renderCard(card));
      if (ref) {
        try {
          await patchMessage(ref, content);
          return ref;
        } catch (error) {
          // 飞书可能不让改不是本 bot 发的消息（"can not modify message"）。
          // 那就另发一条：开着的新消息还能点，结算了的没有按钮，多一条比少一条好。
          // 幂等键带上版本，重试这一条不会多出第三条。
          const version = card.state === "open" ? undefined : 1;
          return sendMessage(idempotencyKey(card.id, version), content);
        }
      }
      // 幂等键只带卡片编号：送达回报丢了重发时不会多出一条。
      return sendMessage(idempotencyKey(card.id), content);
    },

    listen(onAnswer): LarkListenHandle {
      return listenLark(program, {
        onLine(line) {
          if (!line.trim()) return;
          let event: unknown;
          try {
            event = JSON.parse(line);
          } catch {
            return;
          }
          const answer = parseAction(event);
          if (answer) onAnswer(answer);
        },
        onRestart(conflict) {
          if (conflict) {
            console.error(
              "[feishu] 飞书那边还记着这个应用的另一条事件连接，拒绝再连：" +
                "在它放开之前卡片点击收不到。常见于刚重启，旧连接可能要几个小时才放开。" +
                "别的电脑也在跑这个应用的监听就先停掉它。1 分钟后再试。",
            );
          } else {
            console.error("[feishu] 卡片点击的监听断了，10 秒后再连");
          }
        },
      }, undefined, prefixArgs);
    },
  };
}
