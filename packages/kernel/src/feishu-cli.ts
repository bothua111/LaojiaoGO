/**
 * 飞书命令行（lark-cli）：发消息、改消息、收点击。
 *
 * 它是外部程序，不是内核的一部分。调用方式照抄 agent-autoloop 的 `plugins/feishu/channel.ts`，
 * 只把错误翻译成中文大白话（参考它的 `explain`）。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";

/** 飞书 API 返回的结构（有就拿，没有就不报）。 */
export type LarkResult = { ok?: boolean; error?: unknown; identity?: unknown; data?: unknown };

/** 把长日志一行化，截到 300 字。 */
function oneLine(text: unknown): string {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * 把 lark-cli 的错误体翻译成中文大白话。
 *
 * 飞书说「没授权」时，通常是 bot 没开权限，跟用户登没登录没关系，
 * 所以提醒去开发者后台开权限，而不是让用户重新登。
 */
export function explainError(
  where: string,
  body: unknown,
  failure: Error | undefined,
  printed: string,
  identity?: string,
): string {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const type = typeof record.type === "string" ? record.type : "";
  const said = typeof record.message === "string" ? oneLine(record.message) : "";
  const because = [type, said].filter(Boolean).join("：");
  if (type === "authorization" || type === "authentication") {
    const page = typeof record.console_url === "string" ? `：${oneLine(record.console_url)}` : "";
    const hint = typeof record.hint === "string" ? oneLine(record.hint) : "";
    if (identity === "bot") {
      return `${where} 没通过飞书授权（${because}）：在飞书开发者后台给这个应用开通所需权限${page}`;
    }
    return `${where} 没通过飞书授权（${because}）：${hint || "在这台电脑运行 lark-cli auth login 重新登录"}`;
  }
  // 事件没订阅：飞书会直接给一个开通链接，扫一下就行。
  if (type === "validation" && typeof record.subtype === "string" && record.subtype === "failed_precondition") {
    const hint = typeof record.hint === "string" ? record.hint : "";
    const link = /https:\/\/\S+/.exec(hint)?.[0];
    if (link) {
      return `${where} 失败：${said}。打开这个链接开通后重试：${link}`;
    }
  }
  if (because) return `${where} 失败：飞书说 ${because}`;
  return `${where} 失败：${oneLine(printed || failure?.message) || "没有说明原因"}`;
}

/**
 * 跑一次 lark-cli，返回解析后的 JSON。
 *
 * 失败（非零退出、非 JSON、出错体）都抛一个带中文解释的 Error，
 * 调用方只管 catch。
 */
export async function lark(
  program: string,
  args: string[],
  input?: string,
  prefixArgs: string[] = [],
): Promise<LarkResult> {
  const allArgs = [...prefixArgs, ...args];
  const ran = await new Promise<{ failure?: Error; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      program,
      allArgs,
      { encoding: "utf8", timeout: 60_000, windowsHide: true },
      (failure, stdout, stderr) => resolve({ failure: failure ?? undefined, stdout, stderr }),
    );
    // stdin 一定要写掉，否则 CLI 会等输入。
    child.stdin?.on("error", () => {
      /* 写不进去就算了，让它按超时走 */
    });
    child.stdin?.end(input);
  });
  const where = `lark-cli ${allArgs.slice(0, 3).join(" ")}`;
  // 做了什么在 stdout，出错在 stderr；出错体可能跟着任一退出码来。
  const printed = ran.failure ? ran.stderr : ran.stdout;
  let out: any;
  try {
    out = JSON.parse(printed);
  } catch {
    out = null;
  }
  const identity =
    typeof out?.identity === "string"
      ? out.identity
      : args.includes("--as")
        ? args[args.indexOf("--as") + 1]
        : "";
  if (out?.ok === false || out?.error) {
    throw new Error(explainError(where, out.error ?? out, undefined, printed, identity));
  }
  if (ran.failure) throw new Error(explainError(where, null, ran.failure, printed));
  if (!out) throw new Error(`${where} 失败：返回的不是 JSON（${oneLine(printed) || "没有输出"}）`);
  return out;
}

/**
 * 长连接监听的回调。
 *
 * `onLine` 收到一行事件（JSON 文本）。
 * `onRestart` 在长连接断开后被调用，带上「是不是被旧连接挡住」。
 */
export type LarkListener = {
  onLine(line: string): void;
  /** 长连接断了。`conflict` 表示飞书那边还记着另一条连接（老连接没放开）。 */
  onRestart(conflict: boolean): void;
};

/** 长连接监听器的句柄。 */
export type LarkListenHandle = {
  /** 停掉监听（会断开长连接）。 */
  stop(): void;
};

/**
 * 启动长连接：`lark-cli event consume card.action.trigger --as bot`。
 *
 * 关键坑（全部来自 agent-autoloop 的实测）：
 * - stdin 必须保持打开：lark-cli 会在 stdin 关闭时结束无界消耗。
 * - 飞书可能记着一条已经断开的连接数小时，那会拒绝每个新监听；
 *   `event status` / `event stop` 只管本机，管不了飞书那边的旧连接。
 * - 所以长连接断了要重开：被旧连接挡住就等 1 分钟，正常断开等 10 秒。
 */
export function listenLark(
  program: string,
  listener: LarkListener,
  signal?: AbortSignal,
  prefixArgs: string[] = [],
): LarkListenHandle {
  let child: ChildProcess | null = null;
  let stopped = false;
  let conflict = false;
  let retryTimer: NodeJS.Timeout | null = null;

  const start = () => {
    if (stopped) return;
    conflict = false;
    child = spawn(
      program,
      [...prefixArgs, "event", "consume", "card.action.trigger", "--as", "bot"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    // 进程起不来也不能拖垮 worker：记一笔就等下一轮。
    child.on("error", () => {
      listener.onLine("");
    });

    // **stdin 必须一直是打开的**：lark-cli 把 stdin 的 EOF 当退出信号
    // （它明确说「stdin closed — shutting down. consume treats stdin EOF as
    // exit signal」）。写端一关，长连接就跟着断，卡片点击再也收不到。
    // 这里保持对 stdin 的引用，别让 Node 的回收器销毁它，
    // 再加一个心跳：定期写空行，管道不会被对端当成半关闭。
    const stdin = child.stdin;
    stdin?.on("error", () => {
      /* 管道断了也没别的办法，close 事件会来 */
    });
    const heartbeat = setInterval(() => {
      if (!stdin?.writable) return;
      stdin.write("\n");
    }, 30_000);
    heartbeat.unref?.();

    let rest = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      const lines = (rest + chunk.toString("utf8")).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) listener.onLine(line);
    });
    child.stdout?.on("end", () => {
      if (rest) listener.onLine(rest);
      rest = "";
    });
    // stderr 里也有信息：冲突的提示就在那儿。
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (/another event bus is already connected/.test(text)) conflict = true;
    });

    child.on("close", () => {
      clearInterval(heartbeat);
      if (stopped) return;
      listener.onRestart(conflict);
      // 长连接断了要重开：被旧连接挡住就等 1 分钟，正常断开等 10 秒。
      const delay = conflict ? 60_000 : 10_000;
      retryTimer = setTimeout(start, delay);
      retryTimer.unref?.();
    });
  };

  start();

  const stop = () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    child?.stdin?.end();
    child?.kill();
  };
  signal?.addEventListener("abort", stop);

  return { stop };
}