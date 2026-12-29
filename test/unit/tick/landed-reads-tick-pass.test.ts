import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import type { CardStage } from "../../../src/core/card-stage.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { TrackerError } from "../../../src/trackers/tracker.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
/**
 * The landed cards of the project-two-demo workload on HQ (2026-12-12), with their tracker
 * states. The first eight are the cards that the landed-no-verifier rule read in each of 111
 * passes that reached the read limit (step closeoutHandoff in the pass log); the rest are
 * landed cards of the same connection that the tracker shows closed. 30 cards, 26 of them
 * closed and 4 open: more reads than the limit of 24 allows.
 */
const WORKLOAD: Record<string, string> = {
  "FRX-1914": "Canceled",
  "FRX-2023": "In Progress",
  "FRX-2027": "In Progress",
  "FRX-2034": "In Progress",
  "FRX-2092": "Done",
  "FRX-2112": "In Progress",
  "FRX-2114": "Done",
  "FRX-2160": "Done",
  "FRX-988": "Done",
  "FRX-2179": "Done",
  "FRX-2174": "Done",
  "FRX-2173": "Done",
  "FRX-2172": "Done",
  "FRX-2169": "Done",
  "FRX-2168": "Done",
  "FRX-2166": "Done",
  "FRX-2164": "Done",
  "FRX-2163": "Done",
  "FRX-2162": "Done",
  "FRX-2161": "Canceled",
  "FRX-2159": "Done",
  "FRX-2158": "Done",
  "FRX-2144": "Canceled",
  "FRX-2143": "Canceled",
  "FRX-2141": "Canceled",
  "FRX-2140": "Canceled",
  "FRX-2139": "Canceled",
  "FRX-2138": "Canceled",
  "FRX-2136": "Canceled",
  "FRX-2135": "Canceled",
};

/** A fake tracker that records each card read that reaches it. */
class ReadTracker extends FakeTracker {
  readonly asked: string[] = [];
  baseline = false;
  override cardsInStates(...args: Parameters<FakeTracker["cardsInStates"]>) {
    if (this.baseline)
      return Promise.resolve(err<TrackerError>({ kind: "request-failed", detail: "off" }));
    return super.cardsInStates(...args);
  }
  override card(...args: Parameters<FakeTracker["card"]>) {
    this.asked.push(args[0]);
    return super.card(...args);
  }
}

/** `baseline` makes the closed-card list fail, so every landed card is read one by one, as before the fix. */
/** Gone Engineer rows of the observed HQ pass: the resumeRules step reads each card once. */
/** The cards the groom step read in the observed HQ pass (beat 848610 of the pass log), by their HQ ids. */
const BACKLOG = [
  "AGX-14",
  "AGX-333",
  "SBY-25",
  "SBY-24",
  "SBY-23",
  "SBY-19",
  "SBY-22",
  "MOX-3290",
  "AGX-24",
  "AGX-11",
  "MOX-3305",
  "AGX-98",
  "MOX-3285",
  "MOX-3284",
  "MOX-3286",
  "MOX-3281",
  "MOX-3283",
  "MOX-3282",
  "MOX-2805",
  "AGX-13",
  "AGX-324",
];

const COMPETING = ["FRX-2085", "FRX-2178", "FRX-2171", "FRX-2026", "FRX-2175"];

async function run(baseline: boolean, landed: Record<string, string>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, "linear.key"), "key\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 20 } },
      maxEngineers: 20,
      linear: { key_file: join(home, "linear.key") },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { reads: { repo: "/r/a", connection: "c", current_milestone: "M3" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new ReadTracker(STATES);
  tracker.baseline = baseline;
  tracker.projectList = [{ id: "pid", name: "reads", url: "u" }];
  for (const [card, state] of Object.entries(landed)) {
    tracker.put(card, state);
    // The card's own stage that the tracker state stands for.
    const stage: CardStage =
      state === "Done" ? "done" : state === "Canceled" ? "canceled" : "in_progress";
    store.setCardStage(card, "todo", stage, "seed", { connection: "c" });
    // The tracker was told this stage: the poll's projection has nothing to send or read.
    store.setWrittenStage(card, stage);
    store.appendEvent("card.landed", { card, connection: "c", commit: "abc" });
  }
  for (const card of BACKLOG)
    tracker.put(card, "Backlog", card, "", {
      milestone: "M3",
      milestoneOrder: 3,
      projectId: "pid",
    });
  const rows: Record<string, unknown>[] = [];
  COMPETING.forEach((card, i) => {
    tracker.put(card, "In Progress");
    const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
    store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "tl",
      card_id: card,
      project: `other-${i}`,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: home,
      status: "running",
      started_at: 1_000,
    });
    store.recordSessionExit(id, "blocked");
    rows.push({
      project: "reads",
      card_id: card,
      machine: "hq",
      unread_count: 0,
      exit_reason: null,
      blocked_reason: null,
      attention: "gone",
    });
  });
  clock.advance(31 * 60_000);
  const { factory } = fakeFactory({ c: tracker });
  const never = async () => {
    throw new Error("no worker");
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key", DEVD_TEST_POLL_LOCK: "off" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      groom: {
        review: never,
        classify: never,
        write: async () => ({ ok: false, reason: "off" }),
        readFile: async () => null,
      },
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: { live: never, stopUnit: never },
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  const events = (kind: string) => {
    const o = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!o.ok) throw new Error(o.error.kind);
    try {
      return o.value.eventsOfKind(kind);
    } finally {
      o.value.close();
    }
  };
  store.close();
  return { deps, tracker, clock, events, home };
}

/** One poll pass of the workload: the reads made, the deferred reads and the flagged cards. */
async function observe(baseline: boolean, landed: Record<string, string> = WORKLOAD) {
  const w = await run(baseline, landed);
  await main(["poll"], w.deps);
  const flagged = w
    .events("tick.flag")
    .filter((e) => String(e.data.key).startsWith("landed-no-verifier:"))
    .map((e) => String(e.data.card))
    .sort();
  // The pass log names the step of each card read: the call site of the read.
  const Line = z.looseObject({
    kind: z.string(),
    call: z.string().optional(),
    step: z.string().optional(),
  });
  const logPath = join(w.home, ".devd", "devd.log");
  const lines = existsSync(logPath)
    ? readFileSync(logPath, "utf8").split("\n").filter(Boolean)
    : [];
  const steps = new Set(
    lines
      .map((l) => Line.safeParse(JSON.parse(l)))
      .flatMap((r) =>
        r.success && r.data.kind === "tick_call" && r.data.call === "tracker.card"
          ? [r.data.step ?? "none"]
          : [],
      ),
  );
  return {
    steps: [...steps],
    reads: [...w.tracker.asked].sort(),
    deferred: w
      .events("tick.deferred")
      .flatMap((e) => (Array.isArray(e.data.cards) ? e.data.cards : [])),
    flagged,
  };
}

/**
 * The call sites of the reads in an observed HQ pass of 41 reads (proof-agt55-read-attribution.txt),
 * with what the fix does to each. Only the landed-no-verifier read of a closed card is avoidable;
 * the others stay and a follow-up card holds them.
 */
const SITES: Record<string, string> = {
  closeoutHandoff: "avoidable for a closed card, removed",
  groomPass: "stays",
  gapAudit: "stays",
  resumeRules: "stays",
};

test("the fix removes the deferred reads of 30 landed cards and keeps the card results", async () => {
  const open = Object.keys(WORKLOAD)
    .filter((c) => WORKLOAD[c] === "In Progress")
    .sort();
  const before = await observe(true);
  const after = await observe(false);
  // Before: the landed-no-verifier rule reads all 30 landed cards one by one beside the
  // 5 competing reads, so the pass reaches its limit of 24 reads and defers the rest.
  // The reads of both runs come from two call sites: resumeRules (the competing gone rows,
  // which stay) and closeoutHandoff (the landed-no-verifier rule, the avoidable one).
  for (const step of [...before.steps, ...after.steps]) expect(Object.keys(SITES)).toContain(step);
  expect([...before.steps].sort()).toEqual(["closeoutHandoff", "resumeRules"]);
  // Before the fix the closeoutHandoff reads use the pass, and the groom step reads nothing;
  // after it the groom step runs and its reads stay (groomPass is not avoidable here).
  expect(after.steps).toContain("groomPass");
  expect(before.steps).not.toContain("groomPass");
  expect(before.reads.length).toBe(24);
  expect(before.deferred.length).toBeGreaterThan(0);
  // After: the 26 closed cards come from one list read, only the open ones are read, none deferred.
  // The avoidable call site is the read of a closed landed card: none is made after the fix.
  const closed = Object.keys(WORKLOAD).filter((c) => !open.includes(c));
  expect(after.reads.filter((c) => closed.includes(c))).toEqual([]);
  expect(before.reads.filter((c) => closed.includes(c)).length).toBeGreaterThan(0);
  // The reads of the open cards stay: a card still open must be read for its flag.
  for (const card of [...open, ...COMPETING]) expect(after.reads).toContain(card);
  expect(after.reads.length).toBeLessThan(24);
  expect(after.deferred).toEqual([]);
  // The card results are equal: the open landed cards are flagged, the closed ones are not.
  expect(after.flagged).toEqual(open);
  expect(before.flagged).toEqual(after.flagged);
});

/** The eight landed cards of the observed HQ pass: the closeoutHandoff reads of beat 848610. */
const OBSERVED = Object.fromEntries(Object.entries(WORKLOAD).slice(0, 8));

test("the eight observed landed cards: closed ones are read no more, the results stay equal", async () => {
  const open = Object.keys(OBSERVED)
    .filter((c) => OBSERVED[c] === "In Progress")
    .sort();
  const before = await observe(true, OBSERVED);
  const after = await observe(false, OBSERVED);
  // Before: the eight cards and the five competing resume cards are 13 reads of two steps.
  expect(before.reads.length).toBe(13);
  expect([...before.steps].sort()).toEqual(["closeoutHandoff", "resumeRules"]);
  for (const card of Object.keys(OBSERVED)) expect(before.reads).toContain(card);
  // After: the four closed cards are not read; the four open ones and the resume reads stay.
  // The groom step also reads once in the fixed run: it is not avoidable and stays.
  const known = new Set([...Object.keys(OBSERVED), ...COMPETING]);
  expect(after.reads.filter((c) => known.has(c)).length).toBe(9);
  for (const card of Object.keys(OBSERVED).filter((c) => !open.includes(c)))
    expect(after.reads).not.toContain(card);
  for (const card of [...open, ...COMPETING]) expect(after.reads).toContain(card);
  expect(after.flagged).toEqual(open);
  expect(before.flagged).toEqual(after.flagged);
  expect(after.deferred).toEqual([]);
});
