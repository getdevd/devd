import { z } from "zod";
import { err, ok, type Result } from "../../core/result.ts";
import type { AccessToken } from "./google-token.ts";
import {
  callLimitMs,
  type ReviewerError,
  type ReviewerFactory,
  type ReviewerReply,
  type ReviewOptions,
  type TokenUsage,
} from "./reviewer.ts";

const REVIEW_TIMEOUT_MS = 15 * 60_000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** What a provider answered, before the shared reply step. */
type Answer = { readonly text: string | null; readonly usage: TokenUsage | null };

const fail = (detail: string, usage: TokenUsage | null = null): Result<never, ReviewerError> =>
  err({ kind: "process-failed", detail, usage });

/** The text a count field holds, or 0. */
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const Obj = z.record(z.string(), z.unknown());
const obj = (v: unknown): Record<string, unknown> => {
  const parsed = Obj.safeParse(v);
  return parsed.success ? parsed.data : {};
};

/**
 * The error of a non-2xx answer. A quota stop (HTTP 429, or the provider's own quota status)
 * is worded so `isRateLimited` takes it; any other status is named by its number alone, and
 * neither the body nor a header is copied, so no secret can reach the detail.
 */
function httpFailure(status: number, body: unknown): Result<never, ReviewerError> {
  const error = obj(obj(body).error);
  // 402 is OpenRouter's out-of-credits stop; the provider's own quota status is the same stop.
  const quota =
    status === 429 ||
    status === 402 ||
    error.status === "RESOURCE_EXHAUSTED" ||
    error.code === 429 ||
    error.code === 402;
  return fail(quota ? "429 Too Many Requests: provider quota" : `HTTP ${status}`);
}

/** The shared call: post, read JSON, map errors, then the structured reply. */
async function post(
  fetcher: Fetch,
  call: {
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body: unknown;
    readonly limitMs: number;
    readonly read: (json: Record<string, unknown>) => Answer;
    readonly structured: boolean;
  },
): Promise<Result<ReviewerReply, ReviewerError>> {
  let res: Response;
  try {
    res = await fetcher(call.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...call.headers },
      body: JSON.stringify(call.body),
      signal: AbortSignal.timeout(call.limitMs),
    });
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))
      return err({ kind: "timed-out", detail: `no answer in ${call.limitMs} ms`, usage: null });
    return fail("could not reach the provider");
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    if (res.ok) return fail("the provider reply was not JSON");
  }
  if (!res.ok) return httpFailure(res.status, json);
  const answer = call.read(obj(json));
  if (answer.text === null)
    return err({ kind: "no-message", detail: "the provider gave no text", usage: answer.usage });
  if (!call.structured) return ok({ message: answer.text, usage: answer.usage });
  try {
    return ok({ message: answer.text, usage: answer.usage, structured: JSON.parse(answer.text) });
  } catch {
    return fail("invalid structured JSON", answer.usage);
  }
}

/** The text of the first Gemini candidate, and its token counts (cached input counted apart). */
function readGemini(json: Record<string, unknown>): Answer {
  const parts = obj(obj(Array.isArray(json.candidates) ? json.candidates[0] : null).content).parts;
  const texts = (Array.isArray(parts) ? parts : [])
    .map((p) => obj(p).text)
    .filter((t): t is string => typeof t === "string");
  const meta = obj(json.usageMetadata);
  const cached = count(meta.cachedContentTokenCount);
  const usage: TokenUsage | null =
    json.usageMetadata === undefined
      ? null
      : {
          input_tokens: Math.max(0, count(meta.promptTokenCount) - cached),
          cache_read_tokens: cached,
          cache_creation_tokens: 0,
          output_tokens: count(meta.candidatesTokenCount) + count(meta.thoughtsTokenCount),
        };
  return { text: texts.length === 0 ? null : texts.join(""), usage };
}

/** The text of the first OpenRouter choice, and its token counts. */
function readOpenRouter(json: Record<string, unknown>): Answer {
  const content = obj(obj(Array.isArray(json.choices) ? json.choices[0] : null).message).content;
  const u = obj(json.usage);
  const cached = count(obj(u.prompt_tokens_details).cached_tokens);
  const usage: TokenUsage | null =
    json.usage === undefined
      ? null
      : {
          input_tokens: Math.max(0, count(u.prompt_tokens) - cached),
          cache_read_tokens: cached,
          cache_creation_tokens: 0,
          output_tokens: count(u.completion_tokens),
        };
  return { text: typeof content === "string" && content !== "" ? content : null, usage };
}

/**
 * The Vertex API host of a region. `global` has no prefix, the multi-region `eu` and `us` use the
 * regional endpoint host, and any other region has a `<region>-` prefix.
 */
function vertexHost(region: string): string {
  if (region === "global") return "aiplatform.googleapis.com";
  if (region === "eu" || region === "us") return `aiplatform.${region}.rep.googleapis.com`;
  return `${region}-aiplatform.googleapis.com`;
}

/** The Vertex generateContent URL. */
function vertexUrl(project: string, region: string, model: string): string {
  const host = vertexHost(region);
  const path = `v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}`;
  return `https://${host}/${path}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

/**
 * A reviewer that calls the Vertex API for the configured model with the host's Google
 * application default login. It needs no file access and no tool: the prompt holds the review.
 */
export const vertexReviewerWith =
  (cfg: {
    readonly fetch: Fetch;
    readonly project: string | undefined;
    readonly region: string | undefined;
    readonly token: AccessToken;
  }): ReviewerFactory =>
  (deps) => ({
    model: deps.model,
    readsCheckout: false,
    async review(prompt: string, options?: ReviewOptions) {
      if (cfg.project === undefined || cfg.region === undefined)
        return fail("set vertex_project and vertex_region in the config");
      const token = await cfg.token(deps);
      if (!token.ok) return fail(token.error);
      const schema = options?.schema;
      return post(cfg.fetch, {
        url: vertexUrl(cfg.project, cfg.region, deps.model),
        headers: { authorization: `Bearer ${token.value}` },
        body: {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: "application/json",
            ...(schema === undefined ? {} : { responseJsonSchema: schema }),
          },
        },
        limitMs: callLimitMs(options, REVIEW_TIMEOUT_MS),
        read: readGemini,
        structured: schema !== undefined,
      });
    },
  });

/**
 * A reviewer that calls the OpenRouter chat API. The key is read at each call from the
 * environment variable the config names; it is sent as the bearer header and goes nowhere else.
 */
export const openrouterReviewerWith =
  (cfg: {
    readonly fetch: Fetch;
    readonly keyVar: string | undefined;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly url?: string;
  }): ReviewerFactory =>
  (deps) => ({
    model: deps.model,
    readsCheckout: false,
    async review(prompt: string, options?: ReviewOptions) {
      if (cfg.keyVar === undefined) return fail("set openrouter_key_var in the config");
      const key = cfg.env[cfg.keyVar];
      if (key === undefined || key === "") return fail(`the variable ${cfg.keyVar} is not set`);
      const schema = options?.schema;
      return post(cfg.fetch, {
        url: cfg.url ?? "https://openrouter.ai/api/v1/chat/completions",
        headers: { authorization: `Bearer ${key}` },
        body: {
          model: deps.model,
          messages: [{ role: "user", content: prompt }],
          ...(schema === undefined
            ? {}
            : {
                response_format: {
                  type: "json_schema",
                  json_schema: { name: "reply", strict: true, schema },
                },
              }),
        },
        limitMs: callLimitMs(options, REVIEW_TIMEOUT_MS),
        read: readOpenRouter,
        structured: schema !== undefined,
      });
    },
  });
