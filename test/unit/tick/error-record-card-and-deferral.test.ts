import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { closeoutHandoff } from "../../../src/tick/finish.ts";
import { type FlagWritten, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, world } from "../../helpers/verify-landed-world.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

function setup() {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config,
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  return { ctx, store, clock, fake };
}

const count = (store: Store, kind: string, card: string) =>
  store.eventsOfKind(kind).filter((e) => e.data.card === card).length;

/** A card with a landed verifier criterion whose verifier spawn is refused with `stderr`. */
async function refuse(stderr: string) {
  const w = world();
  w.engineer();
  w.land(C1);
  Object.assign(w.ctx.seams, {
    spawn: async () => ({ exitCode: 1, stdout: "", stderr: `${stderr}\n` }),
  });
  await w.run();
  return w.store;
}

test("a refusal that the card waits for another card is a deferral, not an error", async () => {
  const store = await refuse("devd spawn: refused: card A-1 waits for A-9 (In Progress)");
  expect(count(store, "tick.deferral", "A-1")).toBe(1);
  expect(count(store, "tick.error", "A-1")).toBe(0);
});

test("a refusal for a genuine fault still writes a tick.error", async () => {
  const store = await refuse("devd spawn: refused: no clone of the repository");
  expect(count(store, "tick.error", "A-1")).toBe(1);
  expect(count(store, "tick.deferral", "A-1")).toBe(0);
});

test("a landed id the parser rejects is a deferral with that id; a valid card is flagged", async () => {
  const { ctx, store, clock, fake } = setup();
  fake.put("A-2", "In Progress", "A-2", "");
  store.appendEvent("card.landed", { card: "BAD_ID-x", connection: "c", commit: "a" });
  store.appendEvent("card.landed", { card: "A-2", connection: "c", commit: "b" });
  clock.advance(40 * 60_000);
  const flags: FlagWritten[] = [];
  const thrown = await closeoutHandoff(ctx, "p", flags).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(thrown).toBeUndefined();
  expect(flags.map((f) => f.card)).toEqual(["A-2"]);
  expect(count(store, "tick.deferral", "BAD_ID-x")).toBe(1);
  expect(store.eventsOfKind("tick.error")).toHaveLength(0);
});
