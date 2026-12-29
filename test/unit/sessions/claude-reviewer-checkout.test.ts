/**
 * The claude reviewer with a checkout: only Read, Grep and Glob, every use confined to the
 * checkout, no settings or MCP server loaded, the allowlisted environment, and the answer and
 * the tool uses read from the stream.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunDeps, RunOutput, RunRequest } from "../../../src/core/run.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";
import { sessionBaseEnv } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SCHEMA = { type: "object" };
const ANSWER = JSON.stringify({ verdict: "PASS", findings: [] });

const line = (event: object) => `${JSON.stringify(event)}\n`;
const init = line({ type: "system", subtype: "init", tools: ["Read", "Grep", "Glob"] });
const toolUse = (id: string) =>
  line({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id, name: "Read", input: { file_path: "src/a.ts" } }],
    },
  });
const toolResult = (id: string) =>
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id }] } });
const text = line({
  type: "assistant",
  message: { content: [{ type: "text", text: "tool_use" }] },
});
const result = (over: object = {}) =>
  line({
    type: "result",
    subtype: "success",
    is_error: false,
    result: ANSWER,
    structured_output: { verdict: "PASS", findings: [] },
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
    ...over,
  });

/**
 * One call through a fake start that streams `chunks` to `onStdout` and returns `stdout` (all
 * chunks unless given: a cap that kept only the tail).
 */
async function call(
  chunks: readonly string[],
  opts: { stdout?: string; checkout?: string; out?: Partial<RunOutput> } = {},
) {
  const seen: RunRequest[] = [];
  const start = async (req: RunRequest, deps: RunDeps) => {
    seen.push(req);
    for (const c of chunks) deps.onStdout?.(c);
    return ok({
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: opts.stdout ?? chunks.join(""),
      stderr: "",
      truncated: opts.stdout !== undefined,
      durationMs: 1,
      ...opts.out,
    });
  };
  const clock = new FakeClock();
  const reviewer = claudeReviewerWith(start)({
    clock,
    logger: new MemoryLogger(clock),
    model: "claude-opus-5-5",
    tool: "claude",
  });
  const checkout = opts.checkout ?? tempDir();
  const reply = await reviewer.review("the prompt", { schema: SCHEMA, checkout });
  return { reply, seen, checkout, reviewer };
}

/** The values that follow `flag` up to the next flag. */
function valuesOf(args: readonly string[], flag: string): string[] {
  const at = args.indexOf(flag);
  if (at < 0) return [];
  const rest = args.slice(at + 1);
  const end = rest.findIndex((a) => a.startsWith("--"));
  return end < 0 ? rest : rest.slice(0, end);
}

describe("claude reviewer arguments with a checkout", () => {
  test("only the three file tools, confined to the checkout, with no settings or MCP server", async () => {
    const { seen, checkout, reviewer } = await call([init, result()]);
    expect(reviewer.readsCheckout).toBe(true);
    expect(seen).toHaveLength(1);
    const req = seen[0];
    if (req === undefined) throw new Error("no call");
    const args = req.args ?? [];
    expect(req.cmd).toBe("claude");
    expect(req.stdin).toBe("the prompt");
    expect(args).toContain("--restricted");
    expect(valuesOf(args, "--setting-sources")).toEqual([""]);
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--no-session-persistence");
    expect(valuesOf(args, "--tools")).toEqual(["Read", "Grep", "Glob"]);
    expect(args.filter((a) => a === "--tools")).toHaveLength(1);
    expect(valuesOf(args, "--permission-mode")).toEqual(["dontAsk"]);
    expect(valuesOf(args, "--permission-prompts")).toEqual(["none"]);
    const allowed = [...valuesOf(args, "--allowedTools"), ...valuesOf(args, "--allowed-tools")];
    expect(allowed.length).toBeGreaterThan(0);
    for (const rule of allowed) expect(rule).toMatch(/^(Read|Grep|Glob)\(\.\/\*\*\)$/);
    expect(args.filter((a) => a === "--allowedTools" || a === "--allowed-tools")).toHaveLength(1);
    expect(args).not.toContain("--add-dir");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(valuesOf(args, "--max-turns")).toEqual(["30"]);
    expect(valuesOf(args, "--output-format")).toEqual(["stream-json"]);
    expect(args).toContain("--verbose");
    expect(valuesOf(args, "--model")).toEqual(["claude-opus-5-5"]);
    expect(valuesOf(args, "--json-schema")).toEqual([JSON.stringify(SCHEMA)]);
    expect(req.cwd).toBe(checkout);
    expect(req.keepOutput).toBe("end");
    expect(req.timeoutMs).toBe(15 * 60_000);
  });

  test("the environment is the sessionBaseEnv allowlist: a GITHUB_TOKEN of the caller is absent", async () => {
    const before = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_sentinel";
    try {
      const { seen } = await call([init, result()]);
      const env = seen[0]?.env;
      expect(env).toBeDefined();
      expect(env?.GITHUB_TOKEN).toBeUndefined();
      expect(Object.values(env ?? {})).not.toContain("ghp_sentinel");
      const allowed = new Set(Object.keys(sessionBaseEnv(process.env)));
      expect(Object.keys(env ?? {}).filter((k) => !allowed.has(k))).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = before;
    }
  });
});

describe("claude reviewer arguments without a checkout", () => {
  test("are origin/main's: no tools, json output, an empty temp directory and the inherited environment", async () => {
    const seen: { req: RunRequest; files: string[] }[] = [];
    const clock = new FakeClock();
    const reviewer = claudeReviewerWith(async (req) => {
      seen.push({ req, files: readdirSync(req.cwd ?? "").filter((f) => f !== ".devd-temp") });
      return ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: JSON.stringify({ is_error: false, result: ANSWER }),
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    })({ clock, logger: new MemoryLogger(clock), model: "claude-opus-5-5", tool: "claude" });
    const reply = await reviewer.review("the prompt", { schema: SCHEMA });
    expect(reply.ok && reply.value.tool_calls).toBeUndefined();
    const call = seen[0];
    if (call === undefined) throw new Error("no call");
    expect(call.req.args).toEqual([
      "--print",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--tools",
      "",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--model",
      "claude-opus-5-5",
      "--json-schema",
      JSON.stringify(SCHEMA),
    ]);
    expect(call.req.cwd).toContain("/.devd/tmp/review/");
    expect(call.files).toEqual([]);
    expect(existsSync(call.req.cwd ?? "")).toBe(false);
    expect(call.req.env).toBeUndefined();
    expect(call.req.keepOutput).toBeUndefined();
  });
});

describe("claude reviewer stream with a checkout", () => {
  test("two tool uses and a final result give the result and tool_calls 2", async () => {
    const chunks = [init, toolUse("t1"), toolResult("t1"), text, toolUse("t2"), toolResult("t2")];
    const { reply } = await call([...chunks, result()]);
    expect(reply).toEqual(
      ok({
        message: ANSWER,
        usage: {
          input_tokens: 10,
          cache_read_tokens: 3,
          cache_creation_tokens: 0,
          output_tokens: 5,
        },
        structured: { verdict: "PASS", findings: [] },
        tool_calls: 2,
      }),
    );
  });

  test("an event split over two chunks is counted once", async () => {
    const use = toolUse("t1");
    const half = Math.floor(use.length / 2);
    const { reply } = await call([init, use.slice(0, half), use.slice(half), result()]);
    expect(reply.ok && reply.value.tool_calls).toBe(1);
  });

  test("the count stays 2 when the stdout cap dropped the first events", async () => {
    const chunks = [init, toolUse("t1"), toolResult("t1"), toolUse("t2"), toolResult("t2")];
    const { reply } = await call([...chunks, result()], {
      stdout: `${toolResult("t2")}${result()}`,
    });
    expect(reply.ok && reply.value.message).toBe(ANSWER);
    expect(reply.ok && reply.value.tool_calls).toBe(2);
  });

  test("a final result with the turn-limit subtype is process-failed", async () => {
    const limit = result({ subtype: "error_max_turns", is_error: true, result: undefined });
    const { reply } = await call([init, toolUse("t1"), limit]);
    expect(reply.ok).toBe(false);
    if (reply.ok) return;
    expect(reply.error.kind).toBe("process-failed");
    expect(reply.error.tool_calls).toBe(1);
    expect(reply.error.usage?.output_tokens).toBe(5);
  });

  test("a timeout is timed-out with the tool uses so far", async () => {
    const { reply } = await call([init, toolUse("t1")], {
      out: { timedOut: true, exitCode: null },
    });
    expect(reply.ok === false && reply.error).toMatchObject({ kind: "timed-out", tool_calls: 1 });
  });
});
