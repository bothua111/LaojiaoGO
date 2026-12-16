/**
 * 微信公众号草稿箱适配器（publish:wechat-draft）。
 *
 * 走官方 API：access_token → 上传封面素材 → draft/add 草稿。
 * 纯函数（markdown 转正文、PNG 生成）与网络调用分开，前者可离线单测。
 *
 * 凭据只从环境变量来：LAOJIAOGO_WECHAT_APPID / LAOJIAOGO_WECHAT_SECRET。
 * 缺凭据时明确报缺哪个变量，不静默降级。
 */
import { deflateSync } from "node:zlib";

const API_BASE = "https://api.weixin.qq.com";

export type WechatCredentials = { appid: string; secret: string };

/** 从环境里读凭据；缺就报缺哪个，不报值。 */
export function wechatCredentialsFrom(env: Record<string, string | undefined>): {
  credentials: WechatCredentials | null;
  unavailable: string | null;
} {
  const appid = env.LAOJIAOGO_WECHAT_APPID;
  const secret = env.LAOJIAOGO_WECHAT_SECRET;
  if (!appid || !secret) {
    const missing = [!appid && "LAOJIAOGO_WECHAT_APPID", !secret && "LAOJIAOGO_WECHAT_SECRET"]
      .filter(Boolean)
      .join("、");
    return { credentials: null, unavailable: `微信公众号凭据缺失：${missing}` };
  }
  return { credentials: { appid, secret }, unavailable: null };
}

// ---------- 纯函数：markdown → 公众号正文 HTML ----------

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escaped = (words: string) => words.replace(/[&<>"]/g, (char) => ENTITIES[char]);

/** 行内格式：`**粗体**`、`*斜体*`、链接。先转义再替换，Agent 写的内容不会带进 HTML 标签。 */
function inline(words: string): string {
  return escaped(words)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
}

/**
 * 极简 markdown → 正文 HTML：标题、段落、列表、引用。
 * 公众号正文只认白名单标签，够用就好。
 */
export function markdownToHtml(markdown: string): string {
  const blocks: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) {
      blocks.push(`<p>${inline(paragraph.join("\n")).replace(/\n/g, "<br/>")}</p>`);
      paragraph = [];
    }
  };
  for (const line of markdown.split("\n")) {
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
    } else if (quote) {
      flush();
      blocks.push(`<blockquote><p>${inline(quote[1])}</p></blockquote>`);
    } else if (bullet || ordered) {
      flush();
      blocks.push(`<li>${inline((bullet ?? ordered)![1])}</li>`);
    } else if (line.trim() === "") {
      flush();
    } else {
      paragraph.push(line.trim());
    }
  }
  flush();
  return blocks.join("\n");
}

/** 从产出里定草稿标题：第一个 `# ` 标题；没有就取第一行。超长截断。 */
export function titleOf(output: string): string {
  const heading = /^#\s+(.+)$/m.exec(output) ?? /^(#{2,4})\s+(.+)$/m.exec(output);
  const line = (heading ? heading[2] ?? heading[1] : output.split("\n").find((l) => l.trim()) ?? "未命名草稿").trim();
  return line.replace(/^#+\s*/, "").replace(/[*_`]/g, "").slice(0, 60);
}

// ---------- 纯函数：生成一张纯色封面 PNG（无依赖的最小编码器） ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)])), data.length + 8);
  return out;
}

/** 生成 900×383 的纯色 PNG（公众号首图推荐比例），中间不留任何字节层面的坑。 */
export function solidPng(width = 900, height = 383, rgb: [number, number, number] = [31, 41, 59]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 2; // 真彩色
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // 无滤波
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

// ---------- 网络调用 ----------

type TokenCache = { token: string; expiresAt: number };
const tokenCache = new Map<string, TokenCache>();

/** 拿 access_token；缓存到过期前 5 分钟。 */
export async function accessToken(credentials: WechatCredentials, now = Date.now()): Promise<string> {
  const cached = tokenCache.get(credentials.appid);
  if (cached && cached.expiresAt > now) return cached.token;
  const url = `${API_BASE}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(credentials.appid)}&secret=${encodeURIComponent(credentials.secret)}`;
  const data = (await fetchJson(url, "GET")) as { access_token?: string; expires_in?: number; errcode?: number; errmsg?: string };
  if (!data.access_token) {
    throw new Error(`拿 access_token 失败：${data.errcode ?? ""} ${data.errmsg ?? "未知错误"}（检查 appid/secret 与公众号后台的 IP 白名单）`);
  }
  tokenCache.set(credentials.appid, {
    token: data.access_token,
    expiresAt: now + Math.max(60, (data.expires_in ?? 7200) - 300) * 1000,
  });
  return data.access_token;
}

async function fetchJson(url: string, method: "GET" | "POST", body?: Buffer | string, contentType?: string): Promise<unknown> {
  const res = await fetch(url, {
    method,
    body,
    headers: contentType ? { "content-type": contentType } : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`微信 API ${res.status}`);
  return JSON.parse(await res.text()) as unknown;
}

/** 上传一张永久图片素材当封面；同一个 appid 只传一次。 */
const thumbCache = new Map<string, string>();
export async function uploadThumb(credentials: WechatCredentials, token: string, png: Buffer = solidPng()): Promise<string> {
  const cached = thumbCache.get(credentials.appid);
  if (cached) return cached;
  const boundary = `laojiao${Date.now()}`;
  const meta = Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="media"; filename="cover.png"\r\ncontent-type: image/png\r\n\r\n`);
  const body = Buffer.concat([meta, png, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const data = (await fetchJson(`${API_BASE}/cgi-bin/material/add_material?access_token=${encodeURIComponent(token)}&type=image`, "POST", body, `multipart/form-data; boundary=${boundary}`)) as { media_id?: string; errcode?: number; errmsg?: string };
  if (!data.media_id) throw new Error(`上传封面素材失败：${data.errcode ?? ""} ${data.errmsg ?? "未知错误"}`);
  thumbCache.set(credentials.appid, data.media_id);
  return data.media_id;
}

export type WechatDraftInput = {
  title: string;
  markdown: string;
  digest?: string;
  author?: string;
};

/** 发一篇到草稿箱，返回草稿的 media_id。 */
export async function addWechatDraft(credentials: WechatCredentials, input: WechatDraftInput): Promise<string> {
  const token = await accessToken(credentials);
  const thumb = await uploadThumb(credentials, token);
  const data = (await fetchJson(`${API_BASE}/cgi-bin/draft/add?access_token=${encodeURIComponent(token)}`, "POST", JSON.stringify({
    articles: [
      {
        title: input.title,
        author: input.author ?? "",
        digest: input.digest ?? input.title,
        content: markdownToHtml(input.markdown),
        thumb_media_id: thumb,
        need_open_comment: 1,
        only_fans_can_comment: 0,
      },
    ],
  }), "application/json")) as { media_id?: string; errcode?: number; errmsg?: string };
  if (!data.media_id) throw new Error(`新建草稿失败：${data.errcode ?? ""} ${data.errmsg ?? "未知错误"}`);
  return data.media_id;
}
