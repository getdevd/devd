/** The Done-card reader ends a card whose sessions are running or stopped by a person. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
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

describe("closeBlockedOfDoneCards ends every open session of a Done card", () => {
  test("a running session", async () => {
    const w = world();
    w.fake.put("R-1", "Done", "done");
    w.store.setCardStage("R-1", "todo", "done", "seed", { connection: "c" });
    session(w, "sr", "R-1");
    await closeBlockedOfDoneCards(w.ctx);
    const row = w.store.getSession("sr");
    expect([row?.state, row?.substate]).toEqual(["ended", "card-closed"]);
  });

  test("a session stopped by a person", async () => {
    const w = world();
    w.fake.put("P-1", "Done", "done");
    w.store.setCardStage("P-1", "todo", "done", "seed", { connection: "c" });
    session(w, "sp", "P-1");
    w.store.recordSessionExit("sp", "stop");
    expect(w.store.getSession("sp")?.substate).toBe("person");
    await closeBlockedOfDoneCards(w.ctx);
    const row = w.store.getSession("sp");
    expect([row?.state, row?.substate]).toEqual(["ended", "card-closed"]);
  });

  test("a running session of a canceled card", async () => {
    const w = world();
    w.fake.put("C-1", "Canceled", "dropped");
    w.store.setCardStage("C-1", "todo", "canceled", "seed", { connection: "c" });
    session(w, "sc", "C-1");
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.store.getSession("sc")?.state).toBe("ended");
    expect(w.store.cardEvents("C-1").some((e) => e.kind === "card.ended")).toBe(true);
  });

  test("a session of a card that stays open is left", async () => {
    const w = world();
    w.fake.put("O-1", "In Progress", "open");
    session(w, "so", "O-1");
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.store.getSession("so")?.state).toBe("running");
  });

  test("a stopped row with no recorded reason is left to restore", async () => {
    const w = world();
    // The tracker shows Done but devd's own stage does not: the row is restore's.
    w.fake.put("U-1", "Done", "moved by a person");
    session(w, "su", "U-1");
    w.store.recordSessionExit("su", null);
    expect(w.store.getSession("su")?.substate).toBe("unrecorded");
    await closeBlockedOfDoneCards(w.ctx);
    expect(w.store.getSession("su")?.state).toBe("stopped");
  });
});
