import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { MemoryLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { googleToken } from "../gates/review/google-token.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd staging-logs --post <id> [--since 1h] [--limit 200]

  --post <id>    the post id; letters, digits, "-" and "_", 6 to 80 characters
  --since <w>    how far back to read: <n>s, <n>m or <n>h; default 1h, at most 24h
  --limit <n>    most lines to print, newest kept; default 200, at most 1000

Prints one line per log entry of the configured services that holds the post id: time, service,
severity and message. Read-only. Secret-shaped values print as ${"[REDACTED]"}.
`;

const MAX_WINDOW_MS = 24 * 3_600_000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
export const REDACTED = "[REDACTED]";

const POST_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{5,79}$/;
const UNIT_MS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000 };

/** One log entry as Cloud Logging returns it; only the fields the command reads. */
export type LogEntry = {
  readonly timestamp: string;
  readonly severity?: string | undefined;
  readonly textPayload?: string | undefined;
  readonly jsonPayload?: unknown;
};

export type LogQuery = {
  readonly project: string;
  readonly service: string;
  readonly filter: string;
  readonly limit: number;
};

/** Reads the newest entries of one query, newest first. Read-only. */
export type LogSource = (query: LogQuery) => Promise<Result<readonly LogEntry[], string>>;

/** What the command needs from the CLI deps. */
type LogDeps = Pick<CliDeps, "clock" | "env" | "out" | "err">;

const Flags = z.strictObject({
  post: z.string(),
  since: z.string().default("1h"),
  limit: z.string().default(String(DEFAULT_LIMIT)),
});

type Request = { readonly post: string; readonly windowMs: number; readonly limit: number };

function parseRequest(args: readonly string[]): Result<Request, string> {
  const parsed = parseFlags(
    args,
    { post: { type: "string" }, since: { type: "string" }, limit: { type: "string" } },
    Flags,
  );
  if (!parsed.ok) return err(parsed.error);
  const { post, since, limit } = parsed.value;
  if (!POST_ID.test(post))
    return err(
      "--post must be 6 to 80 letters, digits, '-' or '_', starting with a letter or digit",
    );
  const w = /^([1-9]\d*)([smh])$/.exec(since);
  if (w === null) return err("--since must look like 30m, 1h or 90s");
  const windowMs = Number(w[1]) * (UNIT_MS[w[2] ?? ""] ?? 0);
  if (windowMs > MAX_WINDOW_MS) return err("--since is above the 24 hour maximum window");
  if (!/^[1-9]\d*$/.test(limit)) return err("--limit must be a positive whole number");
  if (Number(limit) > MAX_LIMIT) return err(`--limit is above the ${MAX_LIMIT} line maximum`);
  return ok({ post, windowMs, limit: Number(limit) });
}

// --- redaction -------------------------------------------------------------------------------

const SECRET_KEY =
  "[A-Za-z0-9_.-]*(?:token|secret|key|password|passwd|authorization)[A-Za-z0-9_.-]*";
const SIGNED_PARAM =
  /(?:^|[?&])(?:x-goog-signature|x-goog-credential|x-amz-signature|x-amz-credential|x-amz-security-token|signature|sig|token|access_token|key|api_key|apikey)=/i;

const SECRET_KEY_AT = new RegExp(`(["']?${SECRET_KEY}["']?\\s*[:=]\\s*)`, "gi");
const SCALAR = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&}\])]+)/;
const CLOSER: Readonly<Record<string, string>> = { "[": "]", "{": "}" };

/** The index just past the quoted string that opens at `i`. */
function afterQuoted(text: string, i: number): number {
  const quote = text.charAt(i);
  let j = i + 1;
  while (j < text.length && text.charAt(j) !== quote) j += text.charAt(j) === "\\" ? 2 : 1;
  return Math.min(j + 1, text.length);
}

/** The length of the value that starts `text`: a whole array or object, or one scalar. */
function valueLength(text: string): number {
  if (CLOSER[text.charAt(0)] === undefined) return SCALAR.exec(text)?.[0].length ?? 0;
  const stack: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === '"' || c === "'") {
      i = afterQuoted(text, i);
      continue;
    }
    const closer = CLOSER[c];
    if (closer !== undefined) stack.push(closer);
    else if (c === stack[stack.length - 1]) stack.pop();
    i++;
    if (stack.length === 0) return i;
  }
  return text.length; // unbalanced (cut off): the rest is the value
}

/** Replaces the value of every key named like a secret, whole, even an array or an object. */
function redactSecretKeys(text: string): string {
  let out = "";
  let at = 0;
  for (const m of text.matchAll(SECRET_KEY_AT)) {
    const start = m.index + m[0].length;
    if (start < at) continue; // inside a value already replaced
    const length = valueLength(text.slice(start));
    if (length === 0) continue;
    out += `${text.slice(at, start)}${REDACTED}`;
    at = start + length;
  }
  return out + text.slice(at);
}

/** Replaces each secret-shaped value in a text with the marker. Order matters: widest first. */
export function redact(text: string): string {
  return (
    redactSecretKeys(text)
      // A URL whose query string looks signed: the whole query goes.
      .replace(/(https?:\/\/[^\s"'<>?#]+)\?([^\s"'<>#]+)/g, (m, base: string, query: string) =>
        SIGNED_PARAM.test(`?${query}`) ? `${base}?${REDACTED}` : m,
      )
      // Authorization-style headers: the whole value.
      .replace(
        /\b(authorization|proxy-authorization|x-api-key|x-auth-token|cookie|set-cookie)(["']?\s*[:=]\s*["']?)[^\r\n"',}]+/gi,
        `$1$2${REDACTED}`,
      )
      // A bearer token.
      .replace(/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`)
      // A key named like token, secret, key or password: JSON, Python repr, key=value.
      // Well-known key shapes that stand alone.
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, REDACTED)
      .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, REDACTED)
      .replace(
        /\b(?:gh[pousr]_|github_pat_|xox[abprs]-|AIza|ya29\.|AKIA|ASIA)[A-Za-z0-9_-]{10,}/g,
        REDACTED,
      )
  );
}

// --- matching and rendering ------------------------------------------------------------------

/** Every string in a JSON value, keys excluded. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value !== null && typeof value === "object")
    for (const v of Object.values(value)) strings(v, out);
  return out;
}

/** True when the post id is in the text payload or in any string of the JSON payload. */
function holdsPost(entry: LogEntry, post: string): boolean {
  if (entry.textPayload?.includes(post) === true) return true;
  return strings(entry.jsonPayload).some((s) => s.includes(post));
}

function messageOf(entry: LogEntry): string {
  if (typeof entry.textPayload === "string") return entry.textPayload;
  const json = entry.jsonPayload;
  const message = z.object({ message: z.string() }).safeParse(json);
  if (message.success) return message.data.message;
  return json === undefined ? "" : JSON.stringify(json);
}

type Line = { readonly time: string; readonly service: string; readonly text: string };

function lineOf(entry: LogEntry, service: string): Line {
  const message = redact(messageOf(entry)).replace(/\s*[\r\n]+\s*/g, " ⏎ ");
  const severity = entry.severity ?? "DEFAULT";
  return {
    time: entry.timestamp,
    service,
    text: `${entry.timestamp} ${service} ${severity} ${message}`,
  };
}

// --- the command -----------------------------------------------------------------------------

/** The Cloud Logging filter of one service: configured project's Cloud Run revisions, one window. */
function filterOf(service: string, post: string, sinceIso: string): string {
  return [
    'resource.type="cloud_run_revision"',
    `resource.labels.service_name="${service}"`,
    `timestamp>="${sinceIso}"`,
    `"${post}"`,
  ].join(" AND ");
}

const Page = z.object({
  entries: z.array(z.looseObject({ timestamp: z.string() })).default([]),
  nextPageToken: z.string().optional(),
});
const Entry = z.object({
  timestamp: z.string(),
  severity: z.string().optional(),
  textPayload: z.string().optional(),
  jsonPayload: z.unknown().optional(),
});

/** One `entries:list` call (a read). A failure names the step, never a value of the reply. */
async function listPage(
  fetcher: typeof fetch,
  access: string,
  query: LogQuery,
  pageToken: string | undefined,
): Promise<Result<{ entries: LogEntry[]; next: string | undefined }, string>> {
  let res: Response;
  try {
    res = await fetcher("https://logging.googleapis.com/v2/entries:list", {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify({
        resourceNames: [`projects/${query.project}`],
        filter: query.filter,
        orderBy: "timestamp desc",
        pageSize: Math.min(query.limit, MAX_LIMIT),
        ...(pageToken === undefined ? {} : { pageToken }),
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    return err("the Cloud Logging call failed");
  }
  if (!res.ok) return err(`Cloud Logging answered HTTP ${res.status}`);
  const page = Page.safeParse(await res.json().catch(() => null));
  if (!page.success) return err("the Cloud Logging reply was not a list of entries");
  const entries = page.data.entries.flatMap((e) => {
    const entry = Entry.safeParse(e);
    return entry.success ? [entry.data] : [];
  });
  return ok({ entries, next: page.data.nextPageToken });
}

/** The real source: Cloud Logging `entries:list` with the machine's own Google login. */
function cloudLoggingSource(deps: LogDeps, fetcher: typeof fetch = fetch): LogSource {
  const token = googleToken(fetcher, deps.env);
  return async (query) => {
    const access = await token({ clock: deps.clock, logger: new MemoryLogger(deps.clock) });
    if (!access.ok) return err(access.error);
    const found: LogEntry[] = [];
    let next: string | undefined;
    for (let page = 0; page < 10 && found.length < query.limit; page++) {
      const read = await listPage(fetcher, access.value, query, next);
      if (!read.ok) return read;
      found.push(...read.value.entries);
      next = read.value.next;
      if (next === undefined || next === "") break;
    }
    return ok(found);
  };
}

/** The project and services the command reads, from the machine config. */
export type LogScope = { readonly project: string; readonly services: readonly string[] };

/** The scope of `staging_logs` in config.json; the error names the first key to set. */
function scopeOfConfig(env: LogDeps["env"]): Result<LogScope, string> {
  const config = loadConfig(join(devdHome(env), "config.json"));
  if (!config.ok) return err(describeConfigError(config.error));
  const { project, services } = config.value.staging_logs ?? {};
  if (project === undefined) return err("set staging_logs.project in config.json");
  if (services === undefined) return err("set staging_logs.services in config.json");
  return ok({ project, services });
}

/** `devd staging-logs --post <id> [--since 1h] [--limit 200]`. */
export async function stagingLogsCommand(
  args: readonly string[],
  deps: LogDeps,
  source: LogSource = cloudLoggingSource(deps),
  scope?: LogScope,
): Promise<number> {
  const request = parseRequest(args);
  if (!request.ok) {
    deps.err(`devd staging-logs: refused: ${request.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { post, windowMs, limit } = request.value;
  const found = scope === undefined ? scopeOfConfig(deps.env) : ok(scope);
  if (!found.ok) {
    deps.err(`devd staging-logs: ${found.error}\n`);
    return EXIT_FAIL;
  }
  const { project, services } = found.value;
  const now = deps.clock.now();
  const sinceMs = now - windowMs;
  const sinceIso = new Date(sinceMs).toISOString();
  const lines: Line[] = [];
  const counts: string[] = [];
  for (const service of services) {
    const read = await source({
      project,
      service,
      filter: filterOf(service, post, sinceIso),
      limit,
    });
    if (!read.ok) {
      deps.err(`devd staging-logs: ${service}: ${read.error}\n`);
      return EXIT_FAIL;
    }
    const mine = read.value.filter(
      (e) =>
        holdsPost(e, post) && Date.parse(e.timestamp) >= sinceMs && Date.parse(e.timestamp) <= now,
    );
    counts.push(`${service}=${mine.length}`);
    for (const entry of mine) lines.push(lineOf(entry, service));
  }
  lines.sort((a, b) => Date.parse(b.time) - Date.parse(a.time));
  const kept = lines.slice(0, limit).reverse();
  for (const line of kept) deps.out(`${line.text}\n`);
  deps.err(`devd staging-logs: ${kept.length} lines (matches per service: ${counts.join(" ")})\n`);
  return EXIT_OK;
}
