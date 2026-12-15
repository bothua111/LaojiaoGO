/**
 * 通知通道：把卡片送到你面前。
 *
 * 通道只负责「送」和「收回答」，不解释卡片内容。
 * 送出去了要回报送达（delivered），送不出去要回报失败（failed），
 * 没回报的过一会儿会重发——所以通道要能处理重复投递。
 */
import type { CardView } from "@laojiaogo/contracts/card.ts";

/** 通道收到一张要送的卡片。 */
export type Delivery = {
  card: CardView;
  /** 卡片链接；通道发给用户的就是它。 */
  link: string;
};

/** 通道接口。 */
export type Channel = {
  /** 通道名。 */
  name: string;
  /**
   * 送一张卡片。返回送达凭据（消息编号等），通道回报时带上它。
   * 抛错表示没送出去。
   */
  send(delivery: Delivery): Promise<string>;
  /**
   * 收回一个回答（用户在通道里点了按钮）。返回 null 表示没有待收的回答。
   * 通道可以轮询，也可以用 webhook 被动接收。
   */
  poll?(): Promise<Answered | null>;
};

/** 通道收到的一个回答。 */
export type Answered = {
  card: number;
  /** 选中的选项下标（从 0 起）；自由回答时是 null。 */
  choice: number | null;
  /** 自由文字。 */
  text: string | null;
  /** 谁回答的。 */
  by: string;
  /** 送达凭据；必须和送出去的那条一致，否则不算。 */
  ref: string | null;
};

/**
 * Webhook 通道：把卡片 POST 到一个地址（飞书机器人、钉钉、企业微信都行）。
 *
 * 只用 Node 内置 fetch，不引 SDK：这些平台的 webhook 都是 POST 一个 JSON。
 */
export type WebhookChannel = {
  name: string;
  url: string;
  /** 自定义头；有些机器人要签名或 token。 */
  headers?: Record<string, string>;
};

/** 建一个 webhook 通道。 */
export function webhookChannel(config: WebhookChannel): Channel {
  return {
    name: config.name,
    async send({ card, link }): Promise<string> {
      const body = JSON.stringify({
        msgtype: "text",
        text: { content: [`【${card.title}】`, card.text, link].filter(Boolean).join("\n") },
      });
      const response = await fetch(config.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...config.headers },
        body,
      });
      if (!response.ok) {
        throw new Error(`通道 ${config.name} 返回 ${response.status}`);
      }
      const text = await response.text();
      // 飞书这类平台会在成功时回一个带 code 的 JSON；把消息编号带回去当作凭据。
      try {
        const parsed = JSON.parse(text) as { data?: { message_id?: string }; message_id?: string };
        return parsed.data?.message_id ?? parsed.message_id ?? "";
      } catch {
        return "";
      }
    },
  };
}

/**
 * 从环境变量读通道配置。
 *
 * 约定：`LAOJIAOGO_CHANNEL_<名字>_URL` 定义一个 webhook 通道，
 * `<名字>` 里的下划线换成短横线。
 */
export function channelsFromEnv(env: NodeJS.ProcessEnv): Channel[] {
  const channels: Channel[] = [];
  for (const [key, value] of Object.entries(env)) {
    const match = /^LAOJIAOGO_CHANNEL_([A-Z0-9_]+)_URL$/.exec(key);
    if (!match || !value) continue;
    const name = match[1].toLowerCase().replace(/_/g, "-");
    const headerKey = `LAOJIAOGO_CHANNEL_${match[1]}_HEADER`;
    const headerRaw = env[headerKey];
    let headers: Record<string, string> | undefined;
    if (headerRaw) {
      try {
        headers = JSON.parse(headerRaw) as Record<string, string>;
      } catch {
        headers = undefined;
      }
    }
    channels.push(webhookChannel({ name, url: value, headers }));
  }
  return channels;
}
