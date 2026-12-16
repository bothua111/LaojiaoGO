/**
 * 飞书通道：把卡片送进飞书，并把飞书里的点击变回一次回答。
 *
 * 走官方 `lark-cli`：它拿着应用的凭据，长连接把点击带回来，
 * 所以这台机器不需要公网地址（照 agent-autoloop 的 `plugins/feishu`）。
 *
 * 两件事分开：
 * - `renderCard` 是纯函数：卡片状态 → 飞书卡片 JSON（Card JSON 2.0）
 * - `parseAction` 是纯函数：一条 lark-cli 事件 → 一次回答
 *
 * 送消息与收点击都要走 lark-cli 子进程，那部分在 `feishu-cli.ts`。
 *
 * 注意：飞书交互卡片的正文是 markdown，Agent 写的字要转义，
 * 否则它写的 `*` 会被当成标记（照 AIHOT 的 `literal`）。
 */

/** 飞书卡片 JSON 2.0。 */
export type FeishuCard = {
  schema: "2.0";
  config: { update_multi: boolean; enable_forward: boolean };
  header?: {
    title: { tag: "plain_text"; content: string };
    subtitle?: { tag: "plain_text"; content: string };
    template: "blue" | "green" | "grey";
  };
  body: { elements: Record<string, unknown>[] };
};

/**
 * Agent 写的字进 markdown：它的标记字符按原样显示。
 *
 * 只转义会改变含义的那几个（`*` `_` `` ` `` `[` `]` `<` `>` `&`）。
 */
export function literal(text: string): string {
  return text.replace(/[&<>*_~`[\]]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** 卡片状态摘要：结算之后卡片上显示什么。 */
function outcomeOf(card: FeishuCardSource): string | null {
  const chosen = card.choice === null ? card.answer : card.options[card.choice];
  if (card.state === "decided") return `你选了「${chosen ?? ""}」，已记录，等待处理。`;
  if (card.state === "closed" && card.kind === "ask") {
    return `不用决定了：${card.result ?? ""}`;
  }
  if (card.state === "closed" && card.result) return card.result;
  return null;
}

/** 渲染卡片要用的东西。 */
export type FeishuCardSource = {
  id: number;
  kind: "ask" | "notice";
  state: "open" | "decided" | "closed";
  title: string;
  text: string;
  options: string[];
  recommend: number | null;
  choice: number | null;
  answer: string | null;
  result: string | null;
  rule: string | null;
  /** 卡片链接：选项不合适时点它回网页回答。 */
  link: string | null;
};

/**
 * 把卡片渲染成飞书卡片。
 *
 * 开着的时候给选项按钮；结算之后把结果写在卡上。
 * 自由回答用 form 提交，按钮名里带卡片编号（表单的提交按钮带不了 value）。
 */
export function renderCard(card: FeishuCardSource): FeishuCard {
  const notice = card.kind === "notice";
  const outcome = outcomeOf(card);

  // 一个选项一块：文字长了会自己换行，不用截断。
  const option = (label: string, index: number) => ({
    tag: "interactive_container",
    width: "fill",
    has_border: true,
    border_color: index === card.recommend ? "blue" : "grey",
    corner_radius: "8px",
    padding: "8px 12px 8px 12px",
    behaviors: [{ type: "callback", value: { card: card.id, choice: index } }],
    elements: [{ tag: "div", text: { tag: "plain_text", content: label } }],
  });

  // 两种表单都提交 `note`：提问用它当回答，通知用它记处理说明。
  const textForm = [
    {
      tag: "form",
      name: notice ? "handling_note" : `ask_text_${card.id}`,
      elements: [
        {
          tag: "input",
          name: "note",
          input_type: "multiline_text",
          rows: 2,
          auto_resize: true,
          max_length: 1000,
          label: {
            tag: "plain_text",
            content: notice ? "处理说明（可不填）" : "选项都不合适，就直接写回答",
          },
          label_position: "top",
          placeholder: {
            tag: "plain_text",
            content: notice
              ? "比如：已回复他视频下周发；或：群发广告，不用管"
              : "写好点“提交文字”；写了再点选项，文字不会带上",
          },
        },
        {
          tag: "button",
          name: notice ? `handling_note_submit_${card.id}` : `ask_text_submit_${card.id}`,
          form_action_type: "submit",
          type: notice ? "primary" : "default",
          text: { tag: "plain_text", content: notice ? "记录并结案" : "提交文字" },
        },
      ],
    },
  ];

  const body: Record<string, unknown>[] = [];
  if (card.text) body.push({ tag: "markdown", content: literal(card.text) });
  if (card.link) {
    body.push({ tag: "markdown", content: `[在浏览器里打开](${card.link})` });
  }

  if (card.state === "open") {
    // 通知先放表单（处理说明在上），提问后放表单（选项在上、兜底在下）。
    if (notice) body.push(...textForm);
    for (const [index, label] of card.options.entries()) body.push(option(label, index));
    if (!notice) body.push(...textForm);
  } else {
    if (outcome) body.push({ tag: "markdown", content: `**${literal(outcome)}**` });
    if (notice && card.answer) {
      body.push({ tag: "div", text: { tag: "plain_text", content: `处理说明：${card.answer}` } });
    }
  }

  return {
    schema: "2.0",
    config: { update_multi: true, enable_forward: false },
    header: {
      title: { tag: "plain_text", content: card.title },
      ...(card.rule && card.rule !== card.title
        ? { subtitle: { tag: "plain_text", content: `来源：${card.rule}` } }
        : {}),
      template: card.state === "open" ? "blue" : card.state === "closed" ? "grey" : "green",
    },
    body: { elements: body },
  };
}

/** 一次从飞书收回来的回答。 */
export type FeishuAnswer = {
  card: number;
  choice: number | null;
  text: string | null;
  by: string;
  /** 送达凭据：飞书那边那条消息的编号。 */
  ref: string | null;
};

/** 飞书把值当 JSON 字符串送过来，可能是空的。 */
function safeJson(text: unknown): unknown {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 把一条 lark-cli 事件解析成一次回答。
 *
 * 认两种来源：
 * - 选项按钮：`action_value` 里带 `{ card, choice }`
 * - 表单提交：按钮名里带卡片编号（`ask_text_submit_12`）
 *
 * 不是本系统的卡片就返回 null（别人的消息、别的应用）。
 */
export function parseAction(event: unknown): FeishuAnswer | null {
  if (typeof event !== "object" || event === null) return null;
  const raw = event as Record<string, unknown>;
  const form = safeJson(raw.form_value) as Record<string, unknown> | null;
  const value = safeJson(raw.action_value) as Record<string, unknown> | null;

  const actionName = String(raw.action_name ?? "");
  // 表单的提交按钮带不了 value，编号藏在按钮名里。
  const named = /^handling_note_submit_(\d+)$/.exec(actionName);
  const words = /^ask_text_submit_(\d+)$/.exec(actionName);

  const fromValue = value?.card;
  const cardId: number | null =
    typeof fromValue === "number" && Number.isInteger(fromValue)
      ? fromValue
      : named
        ? Number(named[1])
        : words
          ? Number(words[1])
          : null;
  if (cardId === null || !Number.isInteger(cardId)) return null;

  const by = String(raw.operator_id ?? "");
  const ref = typeof raw.message_id === "string" ? raw.message_id : null;

  if (words) {
    // 提问的文字回答：光有字才算回答，空的不算。
    const note = typeof form?.note === "string" ? form.note : "";
    if (!note.trim()) return null;
    return { card: cardId, choice: null, text: note, by, ref };
  }

  // 通知只有一个意思：处理完了。提交表单就等于选了它。
  const fromChoice = value?.choice;
  const choice: number | null =
    typeof fromChoice === "number" && Number.isInteger(fromChoice) ? fromChoice : form ? 0 : null;
  if (choice === null) return null;
  const note = typeof form?.note === "string" ? form.note : null;
  return { card: cardId, choice, text: note, by, ref };
}

/**
 * 幂等键：飞书用它去重，同一个键发两次只会有一条消息。
 *
 * 只用卡片编号，不带版本 —— 送达回报丢了重发时，不能多出一条。
 * 结算后的卡片要另发一条时，键带上版本（照 agent-autoloop 的做法）。
 */
export function idempotencyKey(cardId: number, version?: number): string {
  return version === undefined
    ? `laojiaogo-card-${cardId}`
    : `laojiaogo-card-${cardId}-v${version}`;
}
