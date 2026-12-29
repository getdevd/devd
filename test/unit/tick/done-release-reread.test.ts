/** A Done release card whose closeout stays missing is read once a pass, not twice. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { closeBlockedOfDoneCards } from "../../../src/tick/close-blocked.ts";
import { finishLanded } from "../../../src/tick/done.ts";
import { fillSlots } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { sharedReads } from "../../../src/trackers/shared-reads.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const COMMIT = "a".repeat(40);
const RELEASE = "A-1";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A Done release card `A-1` with a claimed closeout the tracker lacks, a ready card, a blocked one. */
function world() {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: 1, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
  };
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
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  const { factory } = fakeFactory({ c: fake });
  const calls = new TickCalls(clock);
  const runner = new StubRunner();
  fake.put(RELEASE, "Done", "Release 0.8.50");
  store.setCardStage(RELEASE, "todo", "done", "seed");
  store.appendEvent("card.landed", { card: RELEASE, connection: "c" });
  store.recordLanding(CardId.parse(RELEASE), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse(RELEASE),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  // The closeout was claimed and posted in an earlier pass; the tracker shows no such comment.
  store.claimCloseout(CardId.parse(RELEASE), "c", "an earlier closeout");
  store.markCloseoutPosted(CardId.parse(RELEASE), "c");
  fake.put("R-1", "Todo", "ready");
  fake.put("B-1", "In Review", "blocked");
  store.insertSession({
    session_id: "sb",
    name: "eng:B-1",
    role: "engineer",
    card_id: "B-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "B-1",
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  store.recordSessionExit("sb", "blocked");
  const spawned: string[] = [];
  const trace: string[] = [];
  addLiveTl(store, ["p"], clock.now(), runner);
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
  const ctx: TickCtx = {
    config,
    tracker: calls.tracker(factory),
    calls,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        trace.push(`spawn ${String(argv[3])}`);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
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
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  return { ctx, store, fake, calls, spawned, trace };
}

describe("a Done release card in a pass with a shared read budget", () => {
  test("blocked cleanup reuses the complete open read without a card request", async () => {
    const w = world();
    const shared = sharedReads(fakeFactory({ c: w.fake }).factory);
    const ctx = { ...w.ctx, tracker: w.calls.tracker(shared) };
    const connection = w.ctx.config.connections?.c;
    if (connection === undefined) throw new Error("connection");
    const tracker = shared("c", connection, "key");
    await tracker.states();
    await tracker.cardsInStates(["s-review"]);
    await closeBlockedOfDoneCards(ctx);
    expect(w.fake.calls.filter((c) => c.op === "card")).toHaveLength(0);
    expect(w.store.getSession("sb")?.exit_reason).toBe("blocked");
    expect(w.store.cardEvents("B-1").filter((e) => e.kind === "card.blocked-checked")).toHaveLength(
      1,
    );
  });

  test("an invalidated open read falls back to Done lookup and closes the blocked session", async () => {
    const w = world();
    const shared = sharedReads(fakeFactory({ c: w.fake }).factory);
    const ctx = { ...w.ctx, tracker: w.calls.tracker(shared) };
    const connection = w.ctx.config.connections?.c;
    if (connection === undefined) throw new Error("connection");
    const tracker = shared("c", connection, "key");
    await tracker.states();
    await tracker.cardsInStates(["s-review"]);
    await tracker.setState(LinearId.parse("B-1"), "s-done");
    w.store.setCardStage("B-1", "todo", "done", "seed");
    await closeBlockedOfDoneCards(ctx);
    expect(w.fake.calls.filter((c) => c.op === "card").map((c) => c.id)).toEqual(["B-1"]);
    expect(w.store.getSession("sb")?.exit_reason).toBe("done");
  });

  test("a failed blocked lookup is not marked checked and retries", async () => {
    const w = world();
    w.fake.failOps.add("card");
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.store.cardEvents("B-1").filter((e) => e.kind === "card.blocked-checked")).toHaveLength(
      0,
    );
    w.fake.failOps.clear();
    w.fake.put("B-1", "Done");
    w.store.setCardStage("B-1", "todo", "done", "seed");
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.fake.calls.filter((c) => c.op === "card")).toHaveLength(2);
    expect(w.store.getSession("sb")?.exit_reason).toBe("done");
  });

  test("checks a deferred blocked card before older blocked cards", async () => {
    const w = world();
    w.fake.put("B-2", "Done", "finished elsewhere");
    w.store.setCardStage("B-2", "todo", "done", "seed");
    w.store.insertSession({
      session_id: "sb2",
      name: "eng:B-2",
      role: "engineer",
      card_id: "B-2",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "B-2",
      cwd: "/w",
      status: "running",
      started_at: 1_001,
    });
    w.store.recordSessionExit("sb2", "blocked");
    w.store.appendEvent("tick.deferred", { cards: ["B-2"], lanes: ["close-blocked"] });
    for (let i = 0; i < 23; i++)
      await w.calls.slow("tracker.card", `X-${i}`, "other", async () => 0);
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.fake.calls.filter((c) => c.op === "card").map((c) => c.id)).toEqual(["B-2"]);
    expect(w.store.getSession("sb2")?.exit_reason).toBe("done");
    expect(w.store.getSession("sb")?.exit_reason).toBe("blocked");
  });

  test("is read once, keeps its closeout result, and the pass goes on", async () => {
    const w = world();
    // The other steps already used four of the twelve reads of the pass.
    for (let i = 0; i < 4; i++)
      await w.calls.slow("tracker.card", `X-${i}`, "other", async () => 0);
    const trace = w.trace;
    await finishLanded(w.ctx, w.ctx.life.clock, "p");
    trace.push(`closeout ${w.store.eventsOfKind("card.closeout-missing").length}`);
    await closeBlockedOfDoneCards(w.ctx);
    await fillSlots(w.ctx, "p");
    const errors = w.store
      .eventsOfKind("tick.error")
      .filter((e) => String(e.data.error ?? e.data.message ?? "").includes("already started"));
    expect(errors).toEqual([]);
    const reads = w.fake.calls.filter((c) => c.op === "card" && c.id === RELEASE);
    expect(reads).toHaveLength(1);
    // The recorded result is the same as before: the first missed pass of the closeout.
    expect(w.store.eventsOfKind("card.closeout-missing").map((e) => e.data.card)).toEqual([
      RELEASE,
    ]);
    // The ready card is processed after the closeout check has recorded its result.
    expect(trace).toEqual(["closeout 1", "spawn R-1"]);
  });
});
