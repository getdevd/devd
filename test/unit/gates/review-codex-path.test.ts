/**
 * The codex review path does not change with the checkout path: no checkout, and the prompt,
 * the `codex exec` arguments, the directory and the environment are the ones origin/main sent.
 * The prompt digest below was taken from origin/main for the same input.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";
import { runReview } from "../../../src/gates/review/gate.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const HEAD = "d".repeat(40);
const TREE = "b".repeat(40);
const MARK = "MARK_7f3c";

/** The sha256 of the prompt the review builds for this input, with the several-landings and root-cause rules. */
const ORIGIN_MAIN_PROMPT_SHA256 =
  "99b5076bb6c7381d91939ef7c7bb85c97d52f9563ecce45b69a40d9614642322";

const DIFF =
  "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a = 0;\n+export const a = 1;\n";

function storeWithVerify() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const result = VerifyResult.parse({
    card_id: "A-1",
    base_commit: BASE,
    head_commit: BASE,
    tree_id: TREE,
    passed: true,
    error_code: null,
    detail: null,
    class: "fix_check",
    reason: null,
    fix_check: null,
    base_outcomes: null,
    head_outcomes: null,
    attempt: 1,
    duration_ms: 1,
    verified_at: 1,
  });
  store.putVerification(
    {
      card_id: CardId.parse("A-1"),
      base_commit: BASE,
      tree_id: TREE,
      passed: true,
      verified_at: 1,
      result,
    },
    "static",
  );
  return { clock, store };
}

const PASS_EVENTS = JSON.stringify({
  type: "item.completed",
  item: { type: "agent_message", text: JSON.stringify({ verdict: "PASS", findings: [] }) },
});

/** One review by the codex reviewer through a fake start; what the start saw. */
async function codexReview(stdout = PASS_EVENTS) {
  const { clock, store } = storeWithVerify();
  const seen: { req: RunRequest; dirFiles: string[]; onStdout: boolean }[] = [];
  const reviewer = codexReviewerWith(async (req, deps) => {
    seen.push({
      req,
      // The marker file of devdTemp is not part of what the review writes.
      dirFiles: readdirSync(req.cwd ?? "")
        .filter((f) => f !== ".devd-temp")
        .sort(),
      onStdout: deps.onStdout !== undefined,
    });
    deps.onStdout?.(`${stdout}\n`);
    const out: RunOutput = {
      pid: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout,
      stderr: "",
      truncated: false,
      durationMs: 1,
    };
    return ok(out);
  })({ clock, logger: new MemoryLogger(clock), model: "gpt-x", tool: "codex" });
  let checkouts = 0;
  const deps = {
    store,
    clock,
    logger: new MemoryLogger(clock),
    reviewer,
    verifyResults: { find: () => null },
    lockDir: tempDir(),
    readCard: async () =>
      ok({
        id: "A-1",
        title: "t",
        description: "x\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works\n",
      }),
    readChange: async () =>
      ok({
        baseCommit: BASE,
        headCommit: HEAD,
        headTree: TREE,
        diff: DIFF,
        files: [{ path: "src/a.ts", text: `export const a = 1; // ${MARK}\n` }],
        omitted: [],
      }),
    makeCheckout: async () => {
      checkouts++;
      return ok({ dir: tempDir(), remove: () => {} });
    },
  };
  const res = await runReview({ card: "A-1", repo: "/none", baseBranch: undefined }, deps);
  return { res, seen, checkouts, store };
}

describe("the codex review path", () => {
  test("makes no checkout and sends origin/main's prompt, arguments, directory and environment", async () => {
    const { res, seen, checkouts } = await codexReview();
    expect(res.ok && res.value.kind).toBe("verdict");
    expect(checkouts).toBe(0);
    expect(seen).toHaveLength(1);
    const [call] = seen;
    if (call === undefined) throw new Error("no codex call");
    const prompt = call.req.stdin ?? "";
    expect(prompt).toContain(MARK);
    expect(prompt).toContain("Make no tool calls");
    expect(prompt).toContain("A tool call ends the review with no verdict.");
    expect(createHash("sha256").update(prompt).digest("hex")).toBe(ORIGIN_MAIN_PROMPT_SHA256);
    const dir = call.req.cwd ?? "";
    expect(dir).toContain("/.devd/tmp/review/");
    expect(call.dirFiles).toEqual(["schema.json"]);
    expect(existsSync(dir)).toBe(false);
    expect(call.req.cmd).toBe("codex");
    expect(call.req.args).toEqual([
      "exec",
      "--json",
      "-s",
      "read-only",
      "--ephemeral",
      "--skip-git-repo-check",
      "-C",
      dir,
      "-m",
      "gpt-x",
      "--output-schema",
      join(dir, "schema.json"),
      "-",
    ]);
    expect(call.req.env).toBeUndefined();
    expect(call.req.maxOutputBytes).toBe(16 * 1024 * 1024);
    expect(call.req.keepOutput).toBeUndefined();
    // The forbidden-call watcher still reads the stream.
    expect(call.onStdout).toBe(true);
  });

  test("an unsupported call event still stops the review with no verdict", async () => {
    const forbidden = JSON.stringify({ type: "error", message: "unsupported call: exec" });
    const { res, store } = await codexReview(forbidden);
    expect(res.ok && res.value.kind).toBe("no-verdict");
    const call = store.eventsOfKind("review.call").at(-1);
    expect(call?.data.outcome).toBe("no-verdict");
    expect(String(call?.data.reason)).toContain("forbidden tool call");
  });
});
