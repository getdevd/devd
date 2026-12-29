/**
 * A missing fact goes back to the worker, and a withheld diff says that the checkout of the decider
 * holds the change.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import type { WorkerBranch } from "../../../src/poll/block-branch.ts";
import { type BlockAnswer, judge } from "../../../src/poll/block-decision.ts";
import { collectBlockInput } from "../../../src/poll/block-input.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T0 = Date.UTC(2026, 11, 27, 12);
const ENG = "11111111-1111-4111-8111-111111111111";

const answer = (o: Partial<BlockAnswer>): BlockAnswer => ({
  outcome: "act",
  next_step: "x",
  why: "y",
  evidence: [],
  affected: [],
  changes: [],
  card_text: "",
  grants: [],
  sure: true,
  wider_reason: "",
  noticed: [],
  ...o,
});

async function world(diffFor: (base: string) => string) {
  const root = tempDir();
  const repo = "/repo";
  const base = "a".repeat(40);
  const home = join(root, ".devd");
  mkdirSync(home);
  const clock = new FakeClock(T0);
  const out = (stdout: string, exitCode: number) => ({
    pid: 0,
    exitCode,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 0,
  });
  // A unit test starts no process: git answers from this stand-in. `git apply` fails for a patch
  // that holds the word "garbage"; each other git call succeeds.
  const runOverride = async (req: RunRequest) =>
    ok(
      req.args?.includes("apply") === true
        ? out("", req.stdin?.includes("garbage") === true ? 1 : 0)
        : out(req.args?.includes("--git-common-dir") === true ? "/repo/.git" : "", 0),
    );
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ENG,
    name: "eng",
    role: "engineer",
    card_id: "mox-1",
    project: "proj",
    machine: "w1",
    runtime: "claude",
    handle: ENG,
    cwd: root,
    status: "running",
    started_at: T0 - 1,
    launch_model: "opus",
  });
  const id = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ENG,
    to: "tl:proj",
    text: "stuck",
    card_id: "mox-1",
  });
  const ask = store.getMessage(id);
  if (ask === null) throw new Error("no ask");
  const worker: WorkerBranch = {
    status: "ok",
    mergeBase: base,
    head: base,
    diff: diffFor(base),
    changedFiles: ["src/a.ts"],
    untracked: [],
  };
  const input = await collectBlockInput(
    {
      store,
      projects: { proj: { repo } },
      decisions: null,
      run: { clock, logger: new MemoryLogger(clock), runOverride },
    },
    ask,
    worker,
  );
  if ("skip" in input) throw new Error(input.skip);
  return input;
}

const KEY = ["abcdefghijklmnop", "1234567890"].join("");
const PATCH = (line: string) =>
  `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n export const a = 1;\n+${line}\n`;

describe("judge", () => {
  test("missing_fact with sure false stays missing_fact", async () => {
    const input = await world(() => PATCH("export const b = 2;"));
    expect(judge(answer({ outcome: "missing_fact", sure: false }), input, null).outcome).toBe(
      "missing_fact",
    );
  });
  test("act with sure false is passed up", async () => {
    const input = await world(() => PATCH("export const b = 2;"));
    expect(judge(answer({ outcome: "act", sure: false }), input, null).outcome).toBe("pass_up");
  });
  test("missing_fact that grants access is passed up", async () => {
    const input = await world(() => PATCH("export const b = 2;"));
    const v = judge(
      answer({ outcome: "missing_fact", sure: false, grants: ["access"] }),
      input,
      null,
    );
    expect(v.outcome).toBe("pass_up");
  });
});

describe("withheld diff", () => {
  test("says the checkout has the diff and names the files, without a diff line", async () => {
    const input = await world(() => PATCH(`const secret = "${KEY}";`));
    const item = input.items.find((i) => i.key === "diff");
    expect(item?.status).toBe("missing");
    expect(item?.text).toContain("checkout has the diff applied");
    expect(item?.text).toContain("src/a.ts");
    expect(item?.text).not.toContain("abcdefghijklmnop");
    expect(item?.text).not.toContain("+++");
  });
  test("a diff that does not apply gives no such claim", async () => {
    const input = await world(() => `${PATCH("export const b = 2;")}garbage`);
    const item = input.items.find((i) => i.key === "diff");
    expect(item?.status).toBe("missing");
    expect(item?.text).not.toContain("checkout has the diff applied");
  });
});
