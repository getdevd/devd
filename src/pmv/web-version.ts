/** One GET reply: the status and the start of the body. */
type HttpReply = { readonly status: number; readonly body: string };

/** Sends one GET to `url` without credentials. Throws on a network error or a timeout. */
export type HttpGet = (url: string, timeoutMs: number) => Promise<HttpReply>;

/** Whether a web environment's version URL names the commit a call checks. */
export type WebVersion =
  | { readonly kind: "at"; readonly url: string }
  | { readonly kind: "not-at"; readonly url: string; readonly line: string }
  | { readonly kind: "unknown"; readonly url: string; readonly why: string };

const VERSION_TIMEOUT_MS = 10_000;
/** The most body bytes devd reads from a version URL. */
const BODY_MAX = 65_536;
/** The most characters of the body's first line that a fact keeps. */
const LINE_MAX = 200;
const SHORT = 12;

const oneLine = (text: string): string =>
  Array.from((text.split("\n")[0] ?? "").trim())
    .slice(0, LINE_MAX)
    .join("");

/** The GET devd sends: no credentials, no cookies, no redirect, at most `BODY_MAX` body bytes. */
export const fetchGet: HttpGet = async (url, timeoutMs) => {
  const res = await fetch(url, {
    method: "GET",
    redirect: "manual",
    credentials: "omit",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader !== undefined && size < BODY_MAX) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader?.cancel().catch(() => {});
  const bytes = new Uint8Array(Math.min(size, BODY_MAX));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, bytes.length - at);
    bytes.set(part, at);
    at += part.length;
  }
  return { status: res.status, body: new TextDecoder("utf-8").decode(bytes) };
};

/**
 * Reads the version URL once. A 2xx body that holds the full `commit` or its first 12
 * characters is `at`; another 2xx body is `not-at`; any other status, a network error or a
 * timeout is `unknown`.
 */
export async function webVersion(get: HttpGet, url: string, commit: string): Promise<WebVersion> {
  let reply: HttpReply;
  try {
    reply = await get(url, VERSION_TIMEOUT_MS);
  } catch (e) {
    const why = oneLine(e instanceof Error ? e.message : String(e));
    return { kind: "unknown", url, why: why === "" ? "the request failed" : why };
  }
  if (reply.status < 200 || reply.status > 299)
    return { kind: "unknown", url, why: `status ${reply.status}` };
  if (reply.body.includes(commit) || reply.body.includes(commit.slice(0, SHORT)))
    return { kind: "at", url };
  return { kind: "not-at", url, line: oneLine(reply.body) };
}
