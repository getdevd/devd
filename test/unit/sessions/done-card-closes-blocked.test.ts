import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { accept } from "../../../src/flow/accept.ts";
import { outsideDone } from "../../../src/flow/acceptance.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { cleanDoneUnits } from "../../../src/sessions/done-cleanup.ts";
import { refreshSessions } from "../../../src/sessions/lifecycle.ts";
import { newTally } from "../../../src/tick/pass.ts";
import * as trackerCards from "../../../src/trackers/cards.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const KEY = "sentinel-linear-key";
const SID = "00000000-0000-4000-8000-000000000001";
/** The send of a state; a Done is sent only for a card whose own stage is done. */
const sendState = trackerCards.moveCard;
const moveCard: typeof sendState = async (cache, open, id, state, options) => {
  if (state === "done") cache.store.setCardStage(id, cache.store.cardStage(id), "done", "test");
  return sendState(cache, open, id, state, options);
};
const A1 = LinearId.parse("A-1");
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
  { id: "s-dup", name: "Duplicate", type: "canceled" },
];
const CONNECTION: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const config: Config = {
  connections: {
    c: CONNECTION,
  },
  projects: { p: { repo: "/r/x/one", connection: "c" } },
};

/** A tracker that runs a hook inside each card read, before it answers. */
class WatchedTracker extends FakeTracker {
  onCard: () => void = () => {};
  onSetState: () => void = () => {};

  override card(id: LinearId) {
    this.onCard();
    return super.card(id);
  }

  override setState(id: LinearId, stateId: string) {
    this.onSetState();
    return super.setState(id, stateId);
  }
}

function world() {
  const dir = tempDir("devd-done-closes-blocked-");
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new WatchedTracker(STATES);
  tracker.put("A-1", "In Progress", "Do the thing");
  tracker.put("A-2", "In Progress", "Do another thing");
  const { factory } = fakeFactory({ c: tracker });
  const built = trackerCards.buildConnection(
    {},
    { name: "c", connection: CONNECTION, project: "p", devdProject: "p" },
    { K: KEY },
    factory,
  );
  if (!built.ok) throw new Error(built.error.kind);
  const open = built.value;
  const runner = new StubRunner();
  /** An Engineer that ended with `devd stuck` after its merge: gone, exit reason blocked. */
  const blocked = (card = "A-1", sid = SID, over: Partial<NewSession> = {}) => {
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
      ...over,
    });
    runner.status_.set(sid, "running");
    store.appendEvent("card.blocked", { card, session: sid, reason: "waiting for the TL" });
    store.recordSessionExit(sid, null);
  };
  const row = (sid = SID) => store.getSession(sid);
  /** The `card.ended` events that name the session. */
  const doneEvents = (sid = SID) =>
    store.eventsOfKind("card.ended").filter((e) => JSON.stringify(e.data.sessions).includes(sid));
  const cache = { store, clock };
  return { dir, clock, store, tracker, factory, open, runner, blocked, row, doneEvents, cache };
}

describe("endCard of a Done card", () => {
  test("ends a blocked session of a Done card with one card.ended that names it", () => {
    const w = world();
    w.blocked();
    expect(w.row()).toMatchObject({ status: "gone", exit_reason: "blocked" });
    expect(typeof w.store.endCard).toBe("function");
    expect(w.store.endCard("A-1", "done", () => false)).toEqual([SID]);
    expect(w.row()).toMatchObject({ state: "ended", substate: "card-closed", exit_reason: "done" });
    expect(w.doneEvents()).toHaveLength(1);
    expect(w.doneEvents()[0]?.data).toMatchObject({ card: "A-1", how: "done" });
    expect(w.store.endCard("A-1", "done", () => false)).toEqual([]);
    expect(w.doneEvents()).toHaveLength(1);
  });

  test("a card that has not ended is left alone by a caller that does not call endCard", () => {
    const w = world();
    w.blocked();
    expect(typeof w.store.endCard).toBe("function");
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.doneEvents()).toEqual([]);
  });

  test("a running session of a Done card ends with it", async () => {
    const w = world();
    w.blocked();
    w.store.markSessionResumed(SID);
    const moved = await moveCard(w.cache, w.open, A1, "done");
    expect(moved.ok).toBe(true);
    expect(w.row()).toMatchObject({ state: "ended", substate: "card-closed" });
    expect(w.doneEvents()).toHaveLength(1);
  });
});

describe("moveCard to Done closes the blocked session", () => {
  test("the session row reads gone, done, where it read blocked before", async () => {
    const w = world();
    w.blocked();
    expect(w.row()?.exit_reason).toBe("blocked");
    const moved = await moveCard(w.cache, w.open, A1, "done");
    expect(moved.ok).toBe(true);
    expect(w.row()).toMatchObject({ status: "gone", exit_reason: "done" });
  });

  test("a move to another state changes nothing", async () => {
    const w = world();
    w.blocked();
    await moveCard(w.cache, w.open, A1, "in_review");
    expect(w.row()?.exit_reason).toBe("blocked");
  });

  test("accept: a FAIL recorded while the tracker moves the card leaves the Engineer blocked", async () => {
    const w = world();
    w.blocked();
    const commit = "a".repeat(40);
    const usage = {
      input_tokens: 0,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    };
    const verdict = (v: "PASS" | "FAIL") =>
      w.store.recordPmvVerdict(
        {
          card_id: CardId.parse("A-1"),
          commit_sha: commit,
          verdict: v,
          criteria: JSON.stringify([{ n: 1, verdict: v, evidence: "e" }]),
        },
        usage,
      );
    w.store.recordLanding(CardId.parse("A-1"), commit);
    verdict("PASS");
    w.tracker.onSetState = () => verdict("FAIL");
    const moved = await accept(w.cache, w.open, A1, "tick", { actor: "tick", cause: "test" });
    expect(moved.ok).toBe(true);
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.doneEvents()).toEqual([]);
    // Control: with the PASS still the newest verdict, the same accept closes the session.
    const c = world();
    c.blocked();
    c.store.recordLanding(CardId.parse("A-1"), commit);
    c.store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: commit,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      usage,
    );
    expect((await accept(c.cache, c.open, A1, "tick", { actor: "tick", cause: "test" })).ok).toBe(
      true,
    );
    expect(c.row()).toMatchObject({ status: "gone", exit_reason: "done" });
  });

  test("a card.done of another card's session is not written", async () => {
    const w = world();
    w.blocked();
    await moveCard(w.cache, w.open, LinearId.parse("A-2"), "done");
    expect(w.row()?.exit_reason).toBe("blocked");
  });
});

describe("every send of Done goes through moveCard", () => {
  test("the projection of a stored Done", async () => {
    const w = world();
    w.blocked();
    // A stored Done stage that the tracker was not told yet.
    w.store.setCardStage(A1, w.store.cardStage(A1), "done", "test", { connection: "c" });
    w.store.recordLanding(CardId.parse(A1), "a".repeat(40));
    w.store.recordPmvVerdict(
      { card_id: CardId.parse(A1), commit_sha: "a".repeat(40), verdict: "PASS", criteria: "[]" },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    const warnings = await applyStageProjections({
      store: w.store,
      clock: w.clock,
      logger: new MemoryLogger(w.clock),
      config,
      env: { K: KEY },
      factory: w.factory,
    });
    expect(warnings).toEqual([]);
    expect(w.tracker.cards.get("A-1")?.state.name).toBe("Done");
    expect(w.row()?.exit_reason).toBe("done");
  });

  test("the tick finish of a landed card", async () => {
    const w = world();
    w.blocked();
    const keyFile = join(w.dir, "linear.key");
    writeFileSync(keyFile, `${KEY}\n`);
    const commit = "a".repeat(40);
    w.store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    w.store.recordLanding(CardId.parse("A-1"), commit);
    w.store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: commit,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    const mod = await import("../../../src/tick/done.ts").catch(() => null);
    expect(mod?.finishLanded).toBeDefined();
    await mod?.finishLanded(
      {
        config: { ...config, linear: { key_file: keyFile } },
        env: { HOME: w.dir },
        tracker: w.factory,
        store: w.store,
        failed: false,
        tally: newTally(),
      },
      w.clock,
      "p",
    );
    expect(w.tracker.cards.get("A-1")?.state.name).toBe("Done");
    expect(w.row()?.exit_reason).toBe("done");
  });

  test("devd card move", async () => {
    const w = world();
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ ...config, claude_model: "test-model" }),
    );
    const dbPath = join(home, ".devd", "devd.db");
    const opened = Store.open(dbPath, w.clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    insertOpen(store, {
      session_id: SID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: SID,
      cwd: "/nonexistent",
      status: "running",
      started_at: NOW - 10_000,
    });
    store.appendEvent("card.blocked", { card: "A-1", session: SID, reason: "waiting" });
    store.recordSessionExit(SID, null);
    store.close();
    const deps: CliDeps = {
      clock: new FakeClock(NOW),
      env: { HOME: home, K: KEY },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: w.factory,
      reviewer: () => {
        throw new Error("devd card never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("this test never starts a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("this test never ships");
      },
      readStdin: async () => "",
    };
    expect(
      await main(
        [
          "card",
          "move",
          "A-1",
          "done",
          "--override",
          "--reason",
          "closure fixture",
          "--project",
          "p",
        ],
        deps,
      ),
    ).toBe(0);
    // `devd sessions` shows the row: state gone, exit reason done.
    let shown = "";
    const listing = await main(["sessions", "--cached"], {
      ...deps,
      out: (t) => (shown += t),
      err: (t) => (shown += t),
      runner: () => new StubRunner(),
    });
    expect(listing).toBe(0);
    const line = shown.split("\n").find((l) => l.includes("eng:A-1")) ?? "";
    expect(line.split(/\s+/)).toEqual(expect.arrayContaining(["gone", "done"]));
    expect(line).not.toContain("blocked");
  });
});

describe("a Done card's blocked session and the resume cap", () => {
  const CAP = "was resumed automatically 3 times, the limit; resume it by hand";

  /** A gone blocked Engineer at 3 message resumes, with a message waiting, observed then ticked. */
  async function poll(done: boolean, held = true): Promise<string[]> {
    const w = world();
    w.blocked();
    // A blocked exit is held from message recovery, so only a plain gone session reaches the limit.
    if (!held) {
      w.store.appendEvent("card.unblocked", { card: "A-1", session: SID });
      w.store.markSessionResumed(SID);
      w.store.recordSessionExit(SID, null);
    }
    for (let i = 0; i < 3; i++) w.store.recordAutoResume(SID, "message");
    w.store.addMessage({
      kind: "owner-line",
      type: "message",
      from: "owner",
      to: "eng:A-1",
      text: "carry on",
    });
    if (done) await moveCard(w.cache, w.open, A1, "done");
    const res = await refreshSessions({
      store: w.store,
      runner: w.runner,
      clock: w.clock,
      lockDir: join(w.dir, "locks"),
      rolesDir: join(w.dir, "roles"),
      git: NO_GIT,
    });
    if (!res.ok) throw new Error(res.error.kind);
    expect(w.runner.resumes).toEqual([]);
    const warnings: string[] = [];
    const cli = depsFor(
      { home: w.dir, clock: w.clock },
      () => {},
      (line) => warnings.push(line),
    );
    await tickPass(
      { ...cli, runner: () => w.runner },
      {},
      {
        store: w.store,
        runner: w.runner,
        clock: w.clock,
        lockDir: join(w.dir, "locks"),
        rolesDir: join(w.dir, "roles"),
        git: NO_GIT,
      },
      main,
    );
    expect(w.runner.resumes).toEqual([]);
    return warnings;
  }

  test("the warning is present for a card that is not Done", async () => {
    expect((await poll(false, false)).some((x) => x.includes(CAP))).toBe(true);
  });

  test("a blocked session at the limit is held and gives no warning", async () => {
    expect((await poll(false)).some((x) => x.includes(CAP))).toBe(false);
  });

  test("the warning is absent for a Done card", async () => {
    expect((await poll(true)).some((x) => x.includes(CAP))).toBe(false);
  });
});

describe("closeBlockedOfDoneCards on the tick", () => {
  type Ctx = Parameters<
    typeof import("../../../src/tick/close-blocked.ts").closeBlockedOfDoneCards
  >[0];

  function tickWorld() {
    const w = world();
    const keyFile = join(w.dir, "linear.key");
    writeFileSync(keyFile, `${KEY}\n`);
    const ctx: Ctx = {
      config: { ...config, linear: { key_file: keyFile } },
      env: { HOME: w.dir },
      tracker: w.factory,
      store: w.store,
      failed: false,
      tally: newTally(),
      life: {
        store: w.store,
        runner: w.runner,
        clock: w.clock,
        lockDir: join(w.dir, "locks"),
        rolesDir: join(w.dir, "roles"),
      },
    };
    const run = async () => {
      const mod = await import("../../../src/tick/close-blocked.ts").catch(() => null);
      expect(mod?.closeBlockedOfDoneCards).toBeDefined();
      await mod?.closeBlockedOfDoneCards(ctx);
    };
    return { ...w, ctx, run };
  }

  test("a card a person moved to Done in the tracker is not repaired: its own stage decides", async () => {
    const w = tickWorld();
    w.blocked();
    // The cache says In Progress: the move happened in the Linear page.
    w.store.upsertTrackerCard({
      connection: "c",
      linear_id: A1,
      title: "t",
      state_id: "s-progress",
      state_name: "In Progress",
      url: "",
      refreshed_at: NOW,
    });
    w.tracker.put("A-1", "Done", "Do the thing");
    await w.run();
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.doneEvents()).toHaveLength(0);
    expect(w.store.cardStage("A-1")).toBe("in_progress");
    expect(w.ctx.failed).toBe(false);
  });

  test("a card canceled in the tracker is repaired like a Done card", async () => {
    const w = tickWorld();
    w.blocked();
    w.tracker.put("A-1", "Canceled", "Do the thing");
    await w.run();
    expect(w.row()?.exit_reason).toBe("done");
    expect(w.doneEvents()).toHaveLength(1);
  });

  test("a card in a custom closed state is repaired by the state type", async () => {
    const w = tickWorld();
    w.blocked();
    w.tracker.put("A-1", "Duplicate", "Do the thing");
    await w.run();
    expect(w.row()?.exit_reason).toBe("done");
  });

  const COMMIT = "c".repeat(40);
  const USAGE = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };
  const verdict = (w: ReturnType<typeof tickWorld>, v: "PASS" | "FAIL") =>
    w.store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-1"),
        commit_sha: COMMIT,
        verdict: v,
        criteria: JSON.stringify([{ n: 1, verdict: v, evidence: "e" }]),
      },
      USAGE,
    );
  const landed = (w: ReturnType<typeof tickWorld>) => {
    w.store.appendEvent("card.landed", { card: "A-1", connection: "c" });
    w.store.recordLanding(CardId.parse("A-1"), COMMIT);
  };
  const doneBy = (w: ReturnType<typeof tickWorld>) =>
    w.store.eventsOfKind("card.ended").map((e) => e.data.how);

  test("a landed card Done in the tracker with no PASS keeps its Engineer blocked", async () => {
    const w = tickWorld();
    w.blocked();
    landed(w);
    w.tracker.put("A-1", "Done", "Do the thing");
    await w.run();
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.store.eventsOfKind("card.ended")).toEqual([]);
    expect(w.store.eventsOfKind("card.blocked-checked").map((e) => e.data.card)).toEqual(["A-1"]);
    expect(w.ctx.failed).toBe(false);
  });

  test("control: a landed card Done in the tracker with a PASS is repaired as before", async () => {
    const w = tickWorld();
    w.blocked();
    landed(w);
    verdict(w, "PASS");
    w.tracker.put("A-1", "Done", "Do the thing");
    // devd's own record accepted the landing, so its stage is done.
    w.store.setCardStage("A-1", w.store.cardStage("A-1"), "done", "test");
    await w.run();
    expect(w.row()?.exit_reason).toBe("done");
    expect(doneBy(w)).toEqual(["done"]);
  });

  test("a landed card canceled in the tracker with no PASS is repaired as before", async () => {
    const w = tickWorld();
    w.blocked();
    landed(w);
    w.tracker.put("A-1", "Canceled", "Do the thing");
    await w.run();
    expect(w.row()?.exit_reason).toBe("done");
  });

  test("the write checks the landing in its own transaction: no card.ended when outsideDone holds", () => {
    const w = tickWorld();
    w.blocked();
    landed(w);
    // A FAIL recorded after the caller checked: the landing is no longer accepted.
    verdict(w, "FAIL");
    w.store.upsertTrackerCard({
      connection: "c",
      linear_id: A1,
      title: "t",
      state_id: "s-done",
      state_name: "Done",
      url: "",
      refreshed_at: NOW,
    });
    expect(w.store.endCard("A-1", "done", () => outsideDone(w.store, "A-1", "c"))).toEqual([]);
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.store.eventsOfKind("card.ended")).toEqual([]);
  });

  test("a landing with a PASS is ended at once, with no tracker read", async () => {
    const w = tickWorld();
    w.blocked();
    landed(w);
    verdict(w, "PASS");
    await w.run();
    expect(w.row()?.exit_reason).toBe("done");
    expect(doneBy(w)).toEqual(["done"]);
  });

  test("a card that is not Done in the tracker is left blocked", async () => {
    const w = tickWorld();
    w.blocked();
    await w.run();
    expect(w.row()?.exit_reason).toBe("blocked");
    expect(w.doneEvents()).toEqual([]);
  });

  test("a session that became running between the read and the write ends with the card", async () => {
    const w = tickWorld();
    w.blocked();
    w.tracker.put("A-1", "Done", "Do the thing");
    w.store.setCardStage("A-1", w.store.cardStage("A-1"), "done", "seed", { connection: "c" });
    // The session runs again while the repair is inside its tracker read: no wait, no timer.
    let reads = 0;
    w.tracker.onCard = () => {
      reads++;
      w.store.markSessionResumed(SID);
    };
    await w.run();
    expect(reads).toBe(1);
    expect(w.row()).toMatchObject({ state: "ended", substate: "card-closed" });
    expect(w.doneEvents()).toHaveLength(1);
  });

  test("the unit cleanup stops a blocked row's unit once, and a repair adds no second stop", async () => {
    const w = tickWorld();
    w.blocked();
    const deps = { store: w.store, runner: w.runner, clock: w.clock, hq: "hq" };
    w.runner.status_.set(SID, "running");
    await cleanDoneUnits(deps);
    expect(w.runner.stops).toEqual([SID]);
    w.tracker.put("A-1", "Done", "Do the thing");
    await w.run();
    await cleanDoneUnits(deps);
    expect(w.runner.stops).toEqual([SID]);
    expect(w.store.eventsOfKind("session.done-unit-stopped")).toHaveLength(1);
    expect(w.store.eventsOfKind("session.done-unit-stopped")[0]?.data.session).toBe(SID);
  });
});
