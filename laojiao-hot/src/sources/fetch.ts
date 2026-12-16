/**
 * 共用的抓取外壳：超时、UA、非 200 直接报错。
 * 抓取失败向上抛——单源失败要被人看见（记进 source_state），不做静默兜底。
 */
export type FetchOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 25_000;

export async function fetchListing(url: string, opts: FetchOptions = {}): Promise<string> {
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers: {
      "user-agent": "LaojiaoHot/0.2 (+personal; collects public feeds)",
      ...opts.headers,
    },
    body: opts.body,
    signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`${url} 返回 ${res.status}`);
  return res.text();
}
