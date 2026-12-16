/**
 * 卡片链接凭据：由主密钥派生，从不落库。
 *
 * 一张卡片由「编号 + 创建时间」找到，链接里带的是 HMAC；
 * 服务端拿同一个密钥重算一遍就知道对不对，不用存任何凭据表。
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** 中台运行所需的环境：主密钥与对外地址。 */
export type Environment = { secret: string; publicUrl: string };

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** 从主密钥派生一个凭据。 */
export const credential = (env: Environment, purpose: string, ...parts: unknown[]) =>
  createHmac("sha256", env.secret)
    .update(JSON.stringify([purpose, ...parts]))
    .digest("base64url");

/** 卡片链接里的凭据。 */
export const cardCredential = (env: Environment, id: unknown, at: unknown) =>
  credential(env, "card", id, at);

/** 校验卡片链接里的凭据。 */
export function cardCredentialValid(env: Environment, id: unknown, at: unknown, given: string): boolean {
  const expected = Buffer.from(cardCredential(env, id, at));
  const actual = Buffer.from(given);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

/** 卡片链接。 */
export function cardLink(env: Environment, id: number, at: number): string {
  const base = env.publicUrl.replace(/\/$/, "");
  return `${base}/c/${id}/${at}/${cardCredential(env, id, at)}`;
}
