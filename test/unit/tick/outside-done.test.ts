import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { recordOverride } from "../../../src/flow/accept.ts";
import { doneOverride, outsideDone } from "../../../src/flow/acceptance.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { cardIsDone, stopFinished } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const COMMIT = "b3c007eddc95f5d3a5d3fee9c5d1f545606ed6c9";
const SID = "9be4f037-f8b6-40f1-906d-6e1201d9d5ce";
const TL = "9e10c35e-67c1-4332-934d-3fed8fa75c8d";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
  { id: "s-duplicate", name: "Duplicate", type: "canceled" },
  { id: "s-shipped", name: "Shipped", type: "completed" },
];
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

/** One project `p` on connection `c`, a FakeTracker, an HQ machine and a stub runner. */
function world() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "sentinel-linear-key\n");
  const machines: NonNullable<Config["machines"]> = { hq: { slots: 4 } };
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    linear: { key_file: keyFile },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const runner = new StubRunner();
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const ctx: TickCtx = {
    config,
    tracker: fakeFactory({ c: fake }).factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: none,
      raiseCap: none,
      spawn: none,
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: none,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  /** devd landed the card at COMMIT through a merge in repo `/r`. */
  const land = (card: string) => {
    const id = CardId.parse(card);
    store.recordMerge({ card_id: id, repo: "/r", merge_time: NOW - 1, card_class: "1-3" });
    store.appendEvent("card.landed", { card, connection: "c" });
    store.recordLanding(id, COMMIT);
  };
  const verdict = (card: string, v: "PASS" | "FAIL") =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(card),
        commit_sha: COMMIT,
        verdict: v,
        criteria: JSON.stringify([{ n: 1, verdict: v, evidence: "e" }]),
      },
      USAGE,
    );
  /** An Engineer of `card` that ended with `devd stuck` after its merge: gone, exit blocked. */
  const blocked = (card: string, sid = SID) => {
    insertOpen(store, {
      session_id: sid,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: sid,
      cwd: join(dir, "wt"),
      status: "running",
      started_at: NOW - 10_000,
    });
    runner.status_.set(sid, "running");
    store.appendEvent("card.blocked", { card, session: sid, reason: "codex 401: re-login" });
    store.recordSessionExit(sid, null);
  };
  /** A running Engineer of `card` on HQ that has been idle long enough to be stopped. */
  const running = (card: string, sid = SID) => {
    insertOpen(store, {
      session_id: sid,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: sid,
      cwd: join(dir, "wt"),
      status: "running",
      started_at: NOW - 10_000,
    });
    runner.status_.set(sid, "running");
    return {
      card_id: card,
      machine: "hq",
      state: "running",
      attention: "ok",
      idle_s: 600,
      tool_running: false,
    };
  };
  const dones = (card: string) =>
    store.eventsOfKind("card.done").filter((e) => e.data.card === card);
  return { ctx, store, fake, runner, clock, land, verdict, blocked, running, dones };
}

describe("doneOverride and outsideDone", () => {
  test("no override is no decision; a TL override is one", () => {
    const w = world();
    w.land("A-1");
    expect(doneOverride(w.store, "A-1", COMMIT, "c")).toBe(false);
    recordOverride(w.store, "A-1", "c", TL, "accepted by the TL");
    expect(doneOverride(w.store, "A-1", COMMIT, "c")).toBe(true);
  });

  test("an old override with actor tracker still stands, so an old closed card is not checked again", () => {
    const w = world();
    w.land("A-1");
    recordOverride(w.store, "A-1", "c", "tracker", "Done set in the tracker");
    expect(doneOverride(w.store, "A-1", COMMIT, "c")).toBe(true);
    expect(outsideDone(w.store, "A-1", "c")).toBe(false);
  });

  test("a TL override older than a tracker override still counts", () => {
    const w = world();
    w.land("A-1");
    recordOverride(w.store, "A-1", "c", TL, "accepted by the TL");
    recordOverride(w.store, "A-1", "c", "tracker", "Done set in the tracker");
    expect(doneOverride(w.store, "A-1", COMMIT, "c")).toBe(true);
  });

  test("outsideDone: false with no landing, a PASS or a real override; true otherwise", () => {
    const w = world();
    expect(outsideDone(w.store, "A-1", "c")).toBe(false);
    w.land("A-1");
    expect(outsideDone(w.store, "A-1", "c")).toBe(true);
    w.verdict("A-1", "FAIL");
    expect(outsideDone(w.store, "A-1", "c")).toBe(true);
    w.verdict("A-1", "PASS");
    expect(outsideDone(w.store, "A-1", "c")).toBe(false);
    w.land("A-2");
    recordOverride(w.store, "A-2", "c", TL, "accepted by the TL");
    expect(outsideDone(w.store, "A-2", "c")).toBe(false);
  });

  test("an override from before the card's newest card.landed does not count", () => {
    const w = world();
    w.land("A-1");
    recordOverride(w.store, "A-1", "c", TL, "accepted by the TL");
    expect(outsideDone(w.store, "A-1", "c")).toBe(false);
    // A new landing of the same commit with other repo commits needs its own decision.
    w.store.appendEvent("card.landed", { card: "A-1", connection: "c", seq: 2, commit: COMMIT });
    expect(doneOverride(w.store, "A-1", COMMIT, "c")).toBe(false);
    expect(outsideDone(w.store, "A-1", "c")).toBe(true);
    recordOverride(w.store, "A-1", "c", TL, "accepted again");
    expect(outsideDone(w.store, "A-1", "c")).toBe(false);
  });

  test("outsideDone is true when the verdict cannot be read", () => {
    const w = world();
    w.land("A-1");
    w.verdict("A-1", "PASS");
    w.store.getPmvVerdict = () => {
      throw new Error("unreadable verdict row");
    };
    expect(outsideDone(w.store, "A-1", "c")).toBe(true);
  });
});

describe("an Engineer of a landed card Done in the tracker", () => {
  test("is not stopped while the landing is not accepted; cardIsDone is false", async () => {
    const w = world();
    w.land("A-1");
    w.fake.put("A-1", "Done");
    const row = w.running("A-1");
    await stopFinished(w.ctx, "p", [row]);
    expect(w.runner.stops).toEqual([]);
    expect(w.store.eventsOfKind("tick.act")).toEqual([]);
    expect(await cardIsDone(w.ctx, "p", "A-1")).toBe(false);
  });

  test("control: with a PASS it is stopped, and cardIsDone is true", async () => {
    const w = world();
    w.land("A-1");
    w.verdict("A-1", "PASS");
    w.fake.put("A-1", "Done");
    const row = w.running("A-1");
    await stopFinished(w.ctx, "p", [row]);
    expect(w.runner.stops).toEqual([SID]);
    expect(await cardIsDone(w.ctx, "p", "A-1")).toBe(true);
  });
});
