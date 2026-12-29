import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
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

describe("a card sent back by the verifier keeps its resumed Engineer", () => {
  test("no card.ended after a send-back; one after a new card.done", async () => {
    const w = world();
    w.fake.put("S-1", "In Progress", "open");
    session(w, "ss", "S-1");
    w.store.appendEvent("card.landed", { card: "S-1" });
    w.store.appendEvent("card.done", { card: "S-1" });
    w.store.appendEvent("verify.sent-back", { card: "S-1", commit: "c1", round: 1 });
    await closeBlockedOfDoneCards(w.ctx);
    const ended = () => w.store.cardEvents("S-1").filter((e) => e.kind === "card.ended");
    expect(ended()).toHaveLength(0);
    expect(w.store.getSession("ss")?.state).toBe("running");
    w.store.appendEvent("card.done", { card: "S-1" });
    // Only a landing that devd accepted ends the card: a done override for it.
    w.store.recordLanding(CardId.parse("S-1"), "c1".padEnd(40, "0"));
    w.store.appendEvent("card.override", {
      card: "S-1",
      connection: "c",
      landing: "c1".padEnd(40, "0"),
      action: "done",
      actor: "tl:p",
      reason: "r",
    });
    await closeBlockedOfDoneCards(w.ctx);
    expect(ended()).toHaveLength(1);
    expect(ended()[0]?.data.how).toBe("done");
  });
});
