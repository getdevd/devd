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

const SHA = "c1".padEnd(40, "0");

/** A card with a landing, a holding PASS and a `card.done`, and one running Engineer. */
function accepted(w: ReturnType<typeof world>) {
  w.fake.put("S-1", "In Progress", "open");
  session(w, "ss", "S-1");
  w.store.recordLanding(CardId.parse("S-1"), SHA);
  w.store.appendEvent("card.landed", { card: "S-1" });
  w.store.appendEvent("card.done", { card: "S-1" });
  w.store.recordPmvVerdict(
    {
      card_id: CardId.parse("S-1"),
      commit_sha: SHA,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
}

const ended = (w: ReturnType<typeof world>) =>
  w.store.cardEvents("S-1").filter((e) => e.kind === "card.ended");

const moveOut = (w: ReturnType<typeof world>) =>
  w.store.appendEvent("card.moved", {
    card: "S-1",
    from: "done",
    to: "todo",
    cause: "symptom-unfallen",
  });

const override = (w: ReturnType<typeof world>) =>
  w.store.appendEvent("card.override", {
    card: "S-1",
    connection: "c",
    landing: SHA,
    action: "done",
    actor: "tl:p",
    reason: "r",
  });

describe("a reopened card keeps its sessions until it is accepted again", () => {
  test("a card moved out of done keeps its running session", async () => {
    const w = world();
    accepted(w);
    moveOut(w);
    await closeBlockedOfDoneCards(w.ctx);
    expect(ended(w)).toHaveLength(0);
    expect(w.store.getSession("ss")?.state).toBe("running");
  });

  test("a new card.done after the move ends the session", async () => {
    const w = world();
    accepted(w);
    moveOut(w);
    w.store.appendEvent("card.done", { card: "S-1" });
    await closeBlockedOfDoneCards(w.ctx);
    expect(ended(w)).toHaveLength(1);
    expect(ended(w)[0]?.data.how).toBe("done");
  });

  test("a done override after the move ends the session", async () => {
    const w = world();
    accepted(w);
    moveOut(w);
    override(w);
    await closeBlockedOfDoneCards(w.ctx);
    expect(ended(w)).toHaveLength(1);
    expect(ended(w)[0]?.data.how).toBe("done");
  });

  test("a card never moved out of done is still ended", async () => {
    const w = world();
    accepted(w);
    await closeBlockedOfDoneCards(w.ctx);
    expect(ended(w)).toHaveLength(1);
  });

  test("a verify.reopened after the done keeps the session", async () => {
    const w = world();
    accepted(w);
    w.store.appendEvent("verify.reopened", { card: "S-1", commit: SHA, by: "tl" });
    await closeBlockedOfDoneCards(w.ctx);
    expect(ended(w)).toHaveLength(0);
    expect(w.store.getSession("ss")?.state).toBe("running");
  });
});
