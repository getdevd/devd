import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as tickCli from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { type CloseBlockedCtx, closeBlockedOfDoneCards } from "../../../src/tick/close-blocked.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "b3c007eddc95f5d3a5d3fee9c5d1f545606ed6c9";
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];

function world() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = { hq: { slots: 4 } };
  const config: Config = {
    linear: { key_file: keyFile },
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
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const calls = new TickCalls(clock);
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
  const ctx: CloseBlockedCtx = {
    config,
    tracker: calls.tracker(factory),
    calls,
    store,
    life,
    env: { HOME: dir, K: "key" },
    tally: newTally(),
    failed: false,
  };
  const none = async () => ({ exitCode: 0, stdout: "", stderr: "" });
  const tick: TickCtx = {
    ...ctx,
    unlocked: async (body) => body(),
    lockLost: null,
    version: "0.0.0",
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
    resumed: { landed: false },
  };
  return { ctx, tick, store, fake };
}
type World = ReturnType<typeof world>;

/** A card with an `eng:` and a `ver:` session, landed and done (the Engineer's exit), no verdict. */
function doneCard(w: World, card: string) {
  w.fake.put(card, "In Progress", "open");
  const row = (name: string): Parameters<Store["insertSession"]>[0] => ({
    session_id: `${name}-s`,
    name,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: name,
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  w.store.insertSession(row(`eng:${card}`));
  w.store.insertSession({ ...row(`ver:${card}`), verifier: true });
  const id = CardId.parse(card);
  w.store.recordMerge({ card_id: id, repo: "/r", merge_time: 1, card_class: "1-3" });
  w.store.appendEvent("card.landed", { card, connection: "c" });
  w.store.recordLanding(id, COMMIT);
  w.store.appendEvent("card.done", { card });
}

const verdict = (w: World, card: string, v: "PASS" | "FAIL") =>
  w.store.recordPmvVerdict(
    {
      card_id: CardId.parse(card),
      commit_sha: COMMIT,
      verdict: v,
      criteria: JSON.stringify([{ n: 1, verdict: v, evidence: "e" }]),
    },
    USAGE,
  );
const state = (w: World, card: string) =>
  w.store
    .listSessions()
    .filter((s) => s.card_id === card)
    .map((s) => s.state);
const ended = (w: World, card: string) =>
  state(w, card).length > 0 && state(w, card).every((s) => s === "ended");
const reasons = (w: World, card: string) =>
  w.store.cardEvents(card).filter((e) => e.kind === "card.ended");

describe("a card ends only when devd accepted it", () => {
  test("a landed, done card with no verdict keeps its sessions", async () => {
    const w = world();
    doneCard(w, "A-1");
    await closeBlockedOfDoneCards(w.ctx);
    expect(state(w, "A-1")).toEqual(["running", "running"]);
    expect(reasons(w, "A-1")).toHaveLength(0);
  });

  test("a FAIL verdict does not end it either", async () => {
    const w = world();
    doneCard(w, "A-1");
    verdict(w, "A-1", "FAIL");
    await closeBlockedOfDoneCards(w.ctx);
    expect(ended(w, "A-1")).toBe(false);
  });

  test("a PASS, a covering waiver and a done override each end it", async () => {
    const w = world();
    for (const c of ["A-1", "A-2", "A-3"]) doneCard(w, c);
    verdict(w, "A-1", "PASS");
    verdict(w, "A-2", "FAIL");
    w.store.appendEvent("pmv.waived", { card: "A-2", commit: COMMIT, criterion: 1, reason: "r" });
    w.store.appendEvent("card.override", {
      card: "A-3",
      connection: "c",
      landing: COMMIT,
      action: "done",
      actor: "tl:p",
      reason: "r",
    });
    await closeBlockedOfDoneCards(w.ctx);
    for (const c of ["A-1", "A-2", "A-3"]) {
      expect(ended(w, c)).toBe(true);
    }
    expect(reasons(w, "A-1")[0]?.data.how).toBe("done");
  });

  test("one tick.done-cleanup event per project lists the checked and the ended cards", async () => {
    const w = world();
    doneCard(w, "A-1");
    doneCard(w, "A-2");
    verdict(w, "A-2", "PASS");
    await closeBlockedOfDoneCards(w.ctx);
    const rows = w.store.eventsOfKind("tick.done-cleanup");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data.project).toBe("p");
    expect(rows[0]?.data.checked).toEqual(["A-1", "A-2"]);
    expect(rows[0]?.data.ended).toEqual(["A-2"]);
  });

  test("a card ended by the tracker read is in the ended list too", async () => {
    const w = world();
    doneCard(w, "A-1");
    w.fake.put("A-1", "Canceled", "closed");
    await closeBlockedOfDoneCards(w.ctx);
    const rows = w.store.eventsOfKind("tick.done-cleanup");
    expect(rows[0]?.data.ended).toEqual(["A-1"]);
    expect(ended(w, "A-1")).toBe(true);
  });

  test("a cleanup that throws writes tick.error and no tick.done-cleanup", async () => {
    const w = world();
    doneCard(w, "A-1");
    w.store.listSessions = () => {
      throw new Error("store gone");
    };
    expect(typeof tickCli.cleanDone).toBe("function");
    await tickCli.cleanDone(w.tick);
    expect(w.store.eventsOfKind("tick.done-cleanup")).toHaveLength(0);
    expect(w.store.eventsOfKind("tick.error").length).toBeGreaterThan(0);
  });
});
