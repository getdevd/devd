import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { devdTemp, pidOwner } from "../../core/devd-temp.ts";
import { err, ok, type Result } from "../../core/result.ts";
import { describeRunError, type RunOutput, type RunRequest, run } from "../../core/run.ts";
import type { StartProcess } from "../../gates/review/codex.ts";
import { EVIDENCE_SERVER, EVIDENCE_TOOL_NAME } from "../../gates/review/evidence.ts";
import { usageLimitLine } from "../../gates/review/held.ts";
import {
  callLimitMs,
  LATEST_MODEL,
  type ReviewerError,
  type ReviewerFactory,
  type ReviewerReply,
  type ReviewOptions,
  shaped,
  type TokenUsage,
} from "../../gates/review/reviewer.ts";
import { sessionBaseEnv } from "../runner.ts";
import { modelOfUsage } from "./model-usage.ts";

const REVIEW_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** The most turns a call with a checkout takes; each tool use is a turn. */
const MAX_TURNS = 30;
/** The `result` subtype of a call that reached `--max-turns`. */
const TURN_LIMIT = "error_max_turns";

const modelArgs = (model: string) => (model === LATEST_MODEL ? [] : ["--model", model]);
const schemaArgs = (schema?: object) =>
  schema === undefined ? [] : ["--json-schema", JSON.stringify(schema)];

/** The `claude --print` arguments. No tools: the reviewer reads only the prompt. */
function claudeArgs(model: string, schema?: object): string[] {
  return [
    "--print",
    "--output-format",
    "json",
    "--no-session-persistence",
    "--tools",
    "",
    "--disable-slash-commands",
    "--strict-mcp-config",
    ...modelArgs(model),
    ...schemaArgs(schema),
  ];
}

/**
 * The arguments of a call with a checkout. The only tools are Read, Grep and Glob, and every use
 * is confined to the working directory: `--restricted` confines the file tools and loads no
 * user, project or local settings (so no hook from them), and under `dontAsk` with no prompts a
 * use that no `./**` rule allows is denied. No MCP server and no slash command is loaded.
 */
function checkoutArgs(model: string, schema?: object, evidenceConfig?: string): string[] {
  const mcp = evidenceConfig === undefined ? [] : ["--mcp-config", evidenceConfig];
  return [
    "--print",
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--restricted",
    "--setting-sources",
    "",
    "--strict-mcp-config",
    ...mcp,
    "--disable-slash-commands",
    "--tools",
    "Read",
    "Grep",
    "Glob",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--allowedTools",
    "Read(./**)",
    "Grep(./**)",
    "Glob(./**)",
    ...(evidenceConfig === undefined ? [] : [EVIDENCE_TOOL_NAME]),
    "--max-turns",
    String(MAX_TURNS),
    ...modelArgs(model),
    ...schemaArgs(schema),
  ];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A token count. A missing count is `missing` (0 for a cache count, null for a required one). */
function count(value: unknown, missing: number | null): number | null {
  if (value === undefined) return missing;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function usageOf(value: unknown): TokenUsage | null {
  if (!isObject(value)) return null;
  const input = count(value.input_tokens, null);
  const output = count(value.output_tokens, null);
  const read = count(value.cache_read_input_tokens, 0);
  const created = count(value.cache_creation_input_tokens, 0);
  if (input === null || output === null || read === null || created === null) return null;
  return {
    input_tokens: input,
    cache_read_tokens: read,
    cache_creation_tokens: created,
    output_tokens: output,
  };
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The `total_cost_usd` of a result object, when it has one. */
function costOf(json: Record<string, unknown> | null): { cost_usd?: number } {
  const cost = json?.total_cost_usd;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? { cost_usd: cost } : {};
}

/** What a finished claude process answered, or why it gave no answer. */
function replyOf(out: RunOutput, limitMs: number): Result<ReviewerReply, ReviewerError> {
  return replyOfJson(parseJson(out.stdout), out, limitMs);
}

/** The answer of a `json` result object, or of the final `result` event of a stream. */
function replyOfJson(
  json: Record<string, unknown> | null,
  out: RunOutput,
  limitMs: number,
): Result<ReviewerReply, ReviewerError> {
  const usage = json === null ? null : usageOf(json.usage);
  const result = json !== null && typeof json.result === "string" ? json.result : null;
  const cost = costOf(json);
  if (out.timedOut) {
    return err({ kind: "timed-out", detail: `no answer in ${limitMs} ms`, usage, ...cost });
  }
  if (out.exitCode !== 0 || json?.is_error === true) {
    const detail = result ?? `exit code ${out.exitCode ?? out.signal}`;
    return err({ kind: "process-failed", detail, usage, ...cost });
  }
  if (result === null || result === "") {
    return err({ kind: "no-message", detail: "claude gave no result", usage, ...cost });
  }
  const model = modelOfUsage(json?.modelUsage);
  return ok({
    message: result,
    usage,
    structured: json?.structured_output,
    ...(model === undefined ? {} : { model }),
    ...cost,
  });
}

/** The last `result` event of a stream-json output, or null. */
function lastResult(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const json = parseJson(lines[i] ?? "");
    if (json?.type === "result") return json;
  }
  return null;
}

/**
 * Counts the `tool_use` blocks of `assistant` events as the stream arrives, by complete line,
 * so a count over the whole stream survives a cap that keeps only its tail.
 */
class ToolTally {
  count = 0;
  evidenceConnected = false;
  #tail = "";

  add(text: string): void {
    const lines = (this.#tail + text).split("\n");
    // A last piece without a newline is not a complete event yet.
    this.#tail = lines.pop() ?? "";
    for (const line of lines) this.#line(line);
  }

  #line(line: string): void {
    if (!line.includes("tool_use") && !line.includes('"init"')) return;
    const json = parseJson(line);
    if (json?.type === "system" && json.subtype === "init") {
      const tools = Array.isArray(json.tools)
        ? json.tools.filter((tool) => typeof tool === "string" && tool.startsWith("mcp__"))
        : [];
      const servers = json.mcp_servers;
      this.evidenceConnected =
        tools.length === 1 &&
        tools[0] === EVIDENCE_TOOL_NAME &&
        Array.isArray(servers) &&
        servers.length === 1 &&
        isObject(servers[0]) &&
        servers[0].name === EVIDENCE_SERVER &&
        servers[0].status === "connected";
      return;
    }
    const message = json?.type === "assistant" ? json.message : undefined;
    const content = isObject(message) ? message.content : undefined;
    if (!Array.isArray(content)) return;
    for (const block of content) if (isObject(block) && block.type === "tool_use") this.count++;
  }
}

/** The answer of a call with a checkout: its final `result` event, and the tool uses counted. */
function streamReplyOf(
  out: RunOutput,
  limitMs: number,
  toolCalls: number,
): Result<ReviewerReply, ReviewerError> {
  const json = lastResult(out.stdout);
  if (!out.timedOut && json?.subtype === TURN_LIMIT) {
    const usage = usageOf(json.usage);
    const detail = `claude reached the limit of ${MAX_TURNS} turns`;
    return err({ kind: "process-failed", detail, usage, tool_calls: toolCalls, ...costOf(json) });
  }
  const reply = replyOfJson(json, out, limitMs);
  return reply.ok
    ? ok({ ...reply.value, tool_calls: toolCalls })
    : err({ ...reply.error, tool_calls: toolCalls });
}

/**
 * One call with a checkout: claude runs in the checkout with the allowlisted environment (no
 * credential variable), and stdout keeps its tail, where the final `result` event is.
 */
async function checkoutCall(
  start: StartProcess,
  deps: Parameters<ReviewerFactory>[0],
  call: { readonly prompt: string; readonly limitMs: number; readonly checkout: string },
  options: ReviewOptions | undefined,
): Promise<Result<ReviewerReply, ReviewerError>> {
  const evidence = options?.evidence;
  if (evidence === undefined) return runCheckout(start, deps, call, options);
  let directory: string | undefined;
  try {
    directory = devdTemp("spec-evidence-reviewer", pidOwner());
    const config = join(directory, "connection.json");
    writeFileSync(
      config,
      JSON.stringify({ mcpServers: { [EVIDENCE_SERVER]: { type: "http", url: evidence.url } } }),
      { flag: "wx", mode: 0o600 },
    );
    return await runCheckout(start, deps, call, options, config);
  } catch {
    return err({
      kind: "process-failed",
      detail: "cannot use the private reviewer connection",
      usage: null,
    });
  } finally {
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
}

async function runCheckout(
  start: StartProcess,
  deps: Parameters<ReviewerFactory>[0],
  call: { readonly prompt: string; readonly limitMs: number; readonly checkout: string },
  options: ReviewOptions | undefined,
  evidenceConfig?: string,
): Promise<Result<ReviewerReply, ReviewerError>> {
  const tally = new ToolTally();
  const { limitMs } = call;
  const res = await start(
    shaped<RunRequest>(
      {
        cmd: "claude",
        args: checkoutArgs(deps.model, options?.schema, evidenceConfig),
        purpose: "review: fresh claude call in a checkout",
        timeoutMs: limitMs,
        cwd: call.checkout,
        env: sessionBaseEnv(process.env),
        stdin: call.prompt,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        keepOutput: "end",
      },
      options?.shape,
    ),
    { ...deps, onStdout: (text) => tally.add(text) },
  );
  if (!res.ok) {
    const detail = describeRunError(res.error);
    return err({ kind: "process-failed", detail, usage: null, tool_calls: tally.count });
  }
  if (
    options?.evidence !== undefined &&
    (!tally.evidenceConnected || !options.evidence.discovered())
  ) {
    const result = lastResult(res.value.stdout);
    // A limit result stops the call before the tools connect: its text is the cause.
    const text = result !== null && typeof result.result === "string" ? result.result : "";
    if (result?.is_error === true && usageLimitLine(text) !== null)
      return err({
        kind: "process-failed",
        detail: text,
        usage: usageOf(result.usage),
        tool_calls: tally.count,
        ...costOf(result),
      });
    return err({
      kind: "process-failed",
      detail: "the evidence tools were not connected and discovered by the restricted reviewer",
      usage: usageOf(result?.usage),
      tool_calls: tally.count,
      ...costOf(result),
    });
  }
  return streamReplyOf(res.value, limitMs, tally.count);
}

/**
 * The production Reviewer: one `claude --print` per call, with no session file. Without a
 * checkout it has no tools and runs in a new empty directory that is removed afterwards. With
 * one it runs there with Read, Grep and Glob confined to it. The prompt goes on stdin.
 */
export const claudeReviewerWith =
  (start: StartProcess): ReviewerFactory =>
  (deps) => ({
    model: deps.model,
    readsCheckout: true,
    async review(prompt, options) {
      const limitMs = callLimitMs(options, REVIEW_TIMEOUT_MS);
      const checkout = options?.checkout;
      if (checkout !== undefined)
        return checkoutCall(start, deps, { prompt, limitMs, checkout }, options);
      if (options?.evidence !== undefined)
        return err({
          kind: "process-failed",
          detail: "evidence review requires a scoped checkout",
          usage: null,
        });
      const dir = devdTemp("review", pidOwner());
      try {
        const res = await start(
          shaped(
            {
              cmd: "claude",
              args: claudeArgs(deps.model, options?.schema),
              purpose: "review: fresh claude call",
              timeoutMs: limitMs,
              cwd: dir,
              stdin: prompt,
              maxOutputBytes: MAX_OUTPUT_BYTES,
            },
            options?.shape,
          ),
          deps,
        );
        if (!res.ok) {
          return err({ kind: "process-failed", detail: describeRunError(res.error), usage: null });
        }
        return replyOf(res.value, limitMs);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  });

export const claudeReviewer: ReviewerFactory = claudeReviewerWith(run);
