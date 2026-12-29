/** A card the cache shows Done or canceled is ended at once,, legacy rows included. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { type CloseBlockedCtx, closeBlockedOfDoneCards } from "../../../src/tick/close-blocked.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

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
  return { ctx, store, fake };
}

function session(w: ReturnType<typeof world>, id: string, card: string) {
  w.store.insertSession({
    session_id: id,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: card,
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
}

/** The card's own stage that devd stored: the stage closes the card, not the tracker cache. */
function cache(w: ReturnType<typeof world>, card: string, state: string) {
  w.store.setCardStage(card, "todo", state === "Done" ? "done" : "canceled", "seed", {
    connection: "c",
  });
  w.store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse(card),
    title: "t",
    state_id: `s-${state}`,
    state_name: state,
    url: "https://l/x",
    refreshed_at: 1,
  });
}

describe("a card the cache and the tracker show closed is ended in the first pass, as the tracker confirms", () => {
  test("a legacy stopped row with no reason and an open wait", async () => {
    const w = world();
    cache(w, "L-1", "Done");
    w.fake.put("L-1", "Done", "closed");
    session(w, "sl", "L-1");
    w.store.recordSessionExit("sl", null);
    w.store.appendEvent("tick.wait-stop", { session: "sl", rule: "blocked", card: "L-1" });
    await closeBlockedOfDoneCards(w.ctx);
    expect([w.store.getSession("sl")?.state, w.store.getSession("sl")?.substate]).toEqual([
      "ended",
      "card-closed",
    ]);
    const events = w.store.cardEvents("L-1").filter((e) => e.kind === "card.ended");
    expect(events).toHaveLength(1);
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.store.cardEvents("L-1").filter((e) => e.kind === "card.ended")).toHaveLength(1);
  });

  test("a canceled card is ended; a card with no stage row, or an open stage, is left", async () => {
    const w = world();
    cache(w, "L-2", "Canceled");
    w.fake.put("L-2", "Canceled", "dropped");
    // L-3 has no stage row, so it reads as todo: it stays open whatever the tracker shows.
    for (const c of ["L-3", "L-4"]) w.fake.put(c, "In Progress", "open");
    session(w, "s2", "L-2");
    session(w, "s3", "L-3");
    session(w, "s4", "L-4");
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.store.getSession("s2")?.state).toBe("ended");
    expect(w.store.cardEvents("L-2").find((e) => e.kind === "card.ended")?.data.how).toBe(
      "canceled",
    );
    expect(w.store.getSession("s3")?.state).toBe("running");
    expect(w.store.getSession("s4")?.state).toBe("running");
  });

  test("a card devd accepted as Done is ended with no tracker read, asks of ended sessions too", async () => {
    const w = world();
    session(w, "sd", "D-1");
    w.store.recordSessionExit("sd", "done");
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "sd",
      to: "tl:p",
      text: "which way?",
    });
    session(w, "sq", "D-1");
    w.store.recordSessionExit("sq", "stop");
    w.store.appendEvent("card.done", { card: "D-1" });
    // devd accepted the landing: a landing and a done override. The tracker holds no such card.
    w.store.recordLanding(CardId.parse("D-1"), "b3c007eddc95f5d3a5d3fee9c5d1f545606ed6c9");
    w.store.appendEvent("card.override", {
      card: "D-1",
      connection: "c",
      landing: "b3c007eddc95f5d3a5d3fee9c5d1f545606ed6c9",
      action: "done",
      actor: "tl:p",
      reason: "r",
    });
    // A read would be an error.
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.store.getSession("sq")?.state).toBe("ended");
    expect(w.store.getMessage(ask)?.close_reason).toBe("card-finished");
    expect(w.store.cardEvents("D-1").filter((e) => e.kind === "card.ended")).toHaveLength(1);
  });

  test("a card with every session ended and an open ask is closed once the tracker confirms", async () => {
    const w = world();
    w.fake.put("D-2", "Done", "closed");
    w.store.setCardStage("D-2", "todo", "done", "seed", { connection: "c" });
    session(w, "se", "D-2");
    w.store.recordSessionExit("se", "done");
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "se",
      to: "tl:p",
      text: "which way?",
    });
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.store.getMessage(ask)?.close_reason).toBe("card-finished");
  });

  test("thirty cards the cache shows closed are all ended in one pass, past the shared read cap", async () => {
    const w = world();
    for (let n = 0; n < 30; n++) {
      const card = `M-${n}`;
      cache(w, card, "Done");
      w.fake.put(card, "Done", "closed");
      session(w, `sm${n}`, card);
      w.store.recordSessionExit(`sm${n}`, "stop");
    }
    await closeBlockedOfDoneCards(w.ctx);
    const left = w.store.listSessions().filter((r) => r.state !== "ended");
    expect(left).toEqual([]);
  });
});
