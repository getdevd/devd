import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunDeps, RunError, RunOutput, RunRequest } from "../../../src/core/run.ts";
import * as codex from "../../../src/gates/review/codex.ts";

const nl = (o: unknown) => `${JSON.stringify(o)}\n`;
const started = (command: string) =>
  nl({ type: "item.started", item: { type: "command_execution", command } });
const PASS = nl({
  type: "item.completed",
  item: { type: "agent_message", text: JSON.stringify({ verdict: "PASS", findings: [] }) },
});

/** Each call prints the next script entry, and the process group ends on SIGTERM. */
function rig(scripts: string[]) {
  const stdins: string[] = [];
  const start = (req: RunRequest, deps: RunDeps): Promise<Result<RunOutput, RunError>> => {
    stdins.push(req.stdin ?? "");
    deps.onSpawn?.(1);
    const text = scripts[stdins.length - 1] ?? "";
    deps.onStdout?.(text);
    return Promise.resolve(
      ok({
        pid: 1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        stdout: text,
        stderr: "",
        truncated: false,
        durationMs: 0,
      }),
    );
  };
  const groups: codex.GroupOps = { signal: () => {}, alive: () => false };
  const clock = new FakeClock();
  const reviewer = codex.codexReviewerWith(
    start,
    groups,
  )({ clock, logger: new MemoryLogger(clock), model: "latest", tool: "codex" });
  return { stdins, review: () => reviewer.review("PROMPT", { checkout: process.cwd() }) };
}

describe("shell command retry", () => {
  test("a rejected shell command is retried once and named in the second prompt", async () => {
    const r = rig([started('bash -lc "cat a | head"'), PASS]);
    const res = await r.review();
    expect(res.ok).toBe(true);
    expect(r.stdins).toHaveLength(2);
    expect(r.stdins[1]).toContain("cat a | head");
  });

  test("a second rejected command fails with the command in the text", async () => {
    const bad = started('bash -lc "cat a | head"');
    const r = rig([bad, bad]);
    const res = await r.review();
    expect(r.stdins).toHaveLength(2);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.detail).toContain("item.started event, tool shell");
      expect(res.error.detail).toContain("cat a | head");
    }
  });

  test("another forbidden call is not retried", async () => {
    const r = rig([nl({ type: "error", message: "unsupported call: apply_patch" })]);
    const res = await r.review();
    expect(r.stdins).toHaveLength(1);
    expect(!res.ok && res.error.detail).toBe("forbidden tool call: error event, tool apply_patch");
  });

  test("a permitted read gives no retry", async () => {
    const r = rig([started('bash -lc "cat a"') + PASS]);
    const res = await r.review();
    expect(res.ok).toBe(true);
    expect(r.stdins).toHaveLength(1);
  });
});
