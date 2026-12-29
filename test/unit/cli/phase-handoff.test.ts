/**
 * The phase boundary: the first `devd review` of an Engineer's run is held when its context is
 * large, and `devd handoff` takes the notes that let the tick continue in a new conversation.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_RETRY } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { readChange } from "../../../src/gates/review/change.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { cardBranch } from "../../helpers/card-worktree.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "c".repeat(40);

const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const CONNECTIONS = {
  one: { kind: "linear", workspace: "w", team: "AGX", api_key_env: "K", states: STATES },
};
const PROJECTS = { devd: { repo: "/nonexistent", connection: "one" } };
const ENGINEER = "00000000-0000-4000-8000-000000000001";
const VERIFIER = "00000000-0000-4000-8000-000000000002";
const NOW = 1_800_000_000_000;

const FULL = [
  "## Done",
  "code written",
  "## Decisions and why",
  "kept the old limit",
  "## Open",
  "nothing",
  "## Files changed",
  "src/a.ts",
  "## Next commands",
  "devd review --card AGX-21",
  "",
].join("\n");

function world(engineerConfig: object = {}, tokens = 130_000, verified = true) {
  const clock = new FakeClock(NOW);
  const home = homeWith({
    connections: CONNECTIONS,
    projects: PROJECTS,
    engineer: engineerConfig,
  });
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const row = (id: string, verifier: boolean) =>
    store.insertSession(
      {
        session_id: id,
        name: `eng:AGX-21:${id.slice(-1)}`,
        role: "engineer",
        card_id: "w_AGX-21",
        project: "devd",
        machine: "hq",
        runtime: "claude",
        handle: id,
        cwd: home,
        status: "running",
        started_at: NOW - 3_600_000,
        ...(verifier ? { verifier: true } : {}),
      },
      { at: NOW - 3_600_000 },
    );
  row(ENGINEER, false);
  row(VERIFIER, true);
  const turn = (id: string, n: number, at = NOW - 60_000) =>
    store.recordSegmentMessages(id, [
      {
        id: `t-${id.slice(-1)}-${n}-${at}`,
        model: "m",
        tool: "claude",
        cli_version: "1",
        at,
        usage: {
          input_tokens: 0,
          cache_read_tokens: n,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
      },
    ]);
  turn(ENGINEER, tokens);
  turn(VERIFIER, tokens);
  // A change that the review can read, with the passed verify result that a review needs.
  const branch = cardBranch("AGX-21", ["src/a.ts"]);
  const change: typeof readChange = async () =>
    ok({
      baseCommit: BASE,
      headCommit: BASE,
      headTree: TREE,
      diff: "diff --git a/src/a.ts b/src/a.ts\n",
      files: [],
      omitted: [],
    });
  if (verified)
    store.putVerification(
      {
        card_id: CardId.parse("w_AGX-21"),
        base_commit: BASE,
        tree_id: TREE,
        passed: true,
        verified_at: 1,
        result: VerifyResult.parse({
          card_id: "w_AGX-21",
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
        }),
      },
      "static",
    );
  const reviewer = new FakeReviewer(() =>
    ok({ message: "", usage: null, structured: { verdict: "PASS", findings: [] } }),
  );
  reviewer.autoStructure = false;
  const tracker = new FakeTracker([{ id: "s", name: "In Progress" }]);
  tracker.put(
    "AGX-21",
    "In Progress",
    "t",
    "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: x\n",
  );
  const run = async (argv: string[], as = ENGINEER) => {
    let out = "";
    let err = "";
    const deps = {
      ...depsFor(
        { home, clock, env: { DEVD_SESSION_ID: as, K: "key" }, cwd: branch.cwd },
        (t) => {
          out += t;
        },
        (t) => {
          err += t;
        },
      ),
      tracker: fakeFactory({ one: tracker }).factory,
      readChange: change,
      reviewer: reviewer.factory(),
    };
    const code = await main(argv, deps);
    return { code, out, err };
  };
  const events = (kind: string) => store.eventsOfKind(kind);
  const notes = (text: string) => {
    const path = join(tempDir(), "notes.md");
    writeFileSync(path, text);
    return path;
  };
  return { home, clock, store, turn, run, events, notes, reviewer };
}

describe("the first review of a run", () => {
  test("is held at 130,000 tokens and prints the handoff line and the five sections", async () => {
    const w = world();
    const r = await w.run(["review", "--card", "AGX-21"]);
    expect(r.code).toBe(EXIT_RETRY);
    expect(w.reviewer.prompts).toHaveLength(0);
    expect(r.out).toContain("handoff: write the notes with devd handoff --card w_AGX-21 --file");
    for (const name of ["Done", "Decisions and why", "Open", "Files changed", "Next commands"])
      expect(r.out).toContain(name);
    const [event] = w.events("engineer.phase-boundary");
    expect(event?.data).toMatchObject({
      card: "w_AGX-21",
      session: ENGINEER,
      context: 130_000,
      threshold: 100_000,
      held: true,
    });
  });

  test("runs at 90,000 tokens", async () => {
    const w = world({}, 90_000);
    const r = await w.run(["review", "--card", "AGX-21"]);
    expect(r.code).not.toBe(EXIT_RETRY);
    expect(r.out).not.toContain("handoff:");
    expect(w.reviewer.prompts).toHaveLength(1);
    expect(w.events("engineer.phase-boundary")[0]?.data.held).toBe(false);
  });

  test("runs at 130,000 tokens when the threshold is 0", async () => {
    const w = world({ handoff_context_tokens: 0 });
    const r = await w.run(["review", "--card", "AGX-21"]);
    expect(r.code).not.toBe(EXIT_RETRY);
    expect(w.reviewer.prompts).toHaveLength(1);
    expect(w.events("engineer.phase-boundary")[0]?.data.held).toBe(false);
  });

  test("is held once per card: a second call of the run gets the review", async () => {
    const w = world();
    await w.run(["review", "--card", "AGX-21"]);
    const again = await w.run(["review", "--card", "AGX-21"]);
    expect(again.code).not.toBe(EXIT_RETRY);
    expect(w.events("engineer.phase-boundary")).toHaveLength(1);
  });

  test("a verifier session is never held and writes no boundary", async () => {
    const w = world();
    const r = await w.run(["review", "--card", "AGX-21"], VERIFIER);
    expect(r.code).not.toBe(EXIT_RETRY);
    expect(w.events("engineer.phase-boundary")).toHaveLength(0);
  });

  test("review reply is not a boundary", async () => {
    const w = world();
    await w.run(["review", "reply", "--card", "AGX-21", "--finding", "f1", "--disputed", "no"]);
    expect(w.events("engineer.phase-boundary")).toHaveLength(0);
  });

  test("a new conversation after the notes is not held, with a boundary of held false", async () => {
    const w = world();
    await w.run(["review", "--card", "AGX-21"]);
    expect((await w.run(["handoff", "--card", "AGX-21", "--file", w.notes(FULL)])).code).toBe(0);
    // The tick resumed the session: a new run with a new conversation and a turn of 120,000.
    w.clock.advance(1_000);
    w.store.recordSessionExit(ENGINEER, "stop");
    w.clock.advance(500);
    expect(w.store.markSessionResumed(ENGINEER)).toBe(true);
    w.store.setConversationId(ENGINEER, "11111111-1111-4111-8111-111111111111");
    w.turn(ENGINEER, 120_000, NOW + 2_000);
    const r = await w.run(["review", "--card", "AGX-21"]);
    expect(r.code).not.toBe(EXIT_RETRY);
    expect(w.reviewer.prompts).toHaveLength(1);
    const boundaries = w.events("engineer.phase-boundary");
    expect(boundaries).toHaveLength(2);
    expect(boundaries[1]?.data).toMatchObject({ context: 120_000, held: false });
  });
});

describe("a review that cannot start", () => {
  test("is no boundary: the later call, with its verify PASS, is held", async () => {
    const w = world({}, 130_000, false);
    const refused = await w.run(["review", "--card", "AGX-21"]);
    expect(refused.code).not.toBe(EXIT_RETRY);
    expect(w.events("engineer.phase-boundary")).toHaveLength(0);
    w.store.putVerification(
      {
        card_id: CardId.parse("w_AGX-21"),
        base_commit: BASE,
        tree_id: TREE,
        passed: true,
        verified_at: 1,
        result: VerifyResult.parse({
          card_id: "w_AGX-21",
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
        }),
      },
      "static",
    );
    const held = await w.run(["review", "--card", "AGX-21"]);
    expect(held.code).toBe(EXIT_RETRY);
    expect(w.events("engineer.phase-boundary")).toHaveLength(1);
  });
});

describe("devd handoff", () => {
  test("is refused, with no event, from a session that holds no boundary", async () => {
    const w = world({}, 90_000);
    await w.run(["review", "--card", "AGX-21"]);
    const under = await w.run(["handoff", "--card", "AGX-21", "--file", w.notes(FULL)]);
    const verifier = await w.run(
      ["handoff", "--card", "AGX-21", "--file", w.notes(FULL)],
      VERIFIER,
    );
    expect(under.code).not.toBe(0);
    expect(verifier.code).not.toBe(0);
    expect(w.events("engineer.phase-handoff-ready")).toHaveLength(0);
  });

  test("refuses a file with no Open section and names it", async () => {
    const w = world();
    await w.run(["review", "--card", "AGX-21"]);
    const r = await w.run([
      "handoff",
      "--card",
      "AGX-21",
      "--file",
      w.notes(FULL.replace("## Open\nnothing\n", "")),
    ]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("Open");
    expect(w.events("engineer.phase-handoff-ready")).toHaveLength(0);
  });

  test("refuses a section with no text", async () => {
    const w = world();
    await w.run(["review", "--card", "AGX-21"]);
    const r = await w.run([
      "handoff",
      "--card",
      "AGX-21",
      "--file",
      w.notes(FULL.replace("nothing\n", "\n")),
    ]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("Open");
  });

  test("refuses a file of 9,000 characters", async () => {
    const w = world();
    await w.run(["review", "--card", "AGX-21"]);
    const r = await w.run([
      "handoff",
      "--card",
      "AGX-21",
      "--file",
      w.notes(`${FULL}${"x".repeat(9_000)}`),
    ]);
    expect(r.code).not.toBe(0);
    expect(w.events("engineer.phase-handoff-ready")).toHaveLength(0);
  });

  test("accepts a full file once: a copy under the devd home and one event", async () => {
    const w = world();
    await w.run(["review", "--card", "AGX-21"]);
    const r = await w.run(["handoff", "--card", "AGX-21", "--file", w.notes(FULL)]);
    expect(r.code).toBe(0);
    const [ready] = w.events("engineer.phase-handoff-ready");
    const path = String(ready?.data.path);
    expect(path.startsWith(join(w.home, ".devd", "handoff", "w_AGX-21"))).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(FULL);
    expect(ready?.data).toMatchObject({ card: "w_AGX-21", session: ENGINEER, context: 130_000 });
    const second = await w.run(["handoff", "--card", "AGX-21", "--file", w.notes(FULL)]);
    expect(second.code).not.toBe(0);
    expect(w.events("engineer.phase-handoff-ready")).toHaveLength(1);
  });
});
