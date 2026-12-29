/** A card reopened by the symptom check that ends done with no new landing gets one blocker. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { openBlocker } from "../../../src/tick/blocker.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { symptomPass } from "../../../src/tick/symptom.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world() {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const { factory } = fakeFactory({ c: new FakeTracker([{ id: "s", name: "Todo" }]) });
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const dir = tempDir();
  const ctx: TickCtx = {
    config: {
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Todo" },
        },
      },
      projects: { p: { repo: "/r", connection: "c" } },
    },
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: never,
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: never,
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  return { store, ctx };
}

const causes = (store: Store, card: string) => store.listBlockers({ card }).map((b) => b.cause);

function seed(store: Store, card: string, order: ("landed" | "reopen" | "done")[]) {
  for (const step of order) {
    if (step === "landed") store.appendEvent("card.landed", { card, connection: "c", commit: "c" });
    else if (step === "reopen")
      store.appendEvent("card.moved", { card, state: "todo", cause: "symptom-unfallen" });
    else store.appendEvent("card.done", { card });
  }
}

test("reopen, done, no later landing: one blocker, and a second pass adds none", async () => {
  const w = world();
  seed(w.store, "A-1", ["landed", "reopen", "done"]);
  await symptomPass(w.ctx, "p");
  await symptomPass(w.ctx, "p");
  expect(causes(w.store, "A-1")).toEqual(["symptom-done-no-landing"]);
});

test("a later landing, an older done event or an open blocker gives none", async () => {
  const w = world();
  seed(w.store, "A-2", ["landed", "reopen", "done", "landed"]);
  seed(w.store, "A-3", ["landed", "done", "reopen"]);
  seed(w.store, "A-4", ["landed", "reopen", "done"]);
  openBlocker(w.store, {
    card: "A-4",
    project: "p",
    cause: "other",
    detail: "d",
    remedy: { kind: "none" },
    check: { kind: "holder-answer" },
  });
  await symptomPass(w.ctx, "p");
  expect(causes(w.store, "A-2")).toEqual([]);
  expect(causes(w.store, "A-3")).toEqual([]);
  expect(causes(w.store, "A-4")).toEqual(["other"]);
});
