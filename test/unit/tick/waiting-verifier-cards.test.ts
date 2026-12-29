import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { landedNoVerifier } from "../../../src/tick/landed-stuck.ts";
import * as openWait from "../../../src/tick/open-wait.ts";
import { type FlagWritten, newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;
const START = 1_800_000_000_000;

function world() {
  const dir = tempDir();
  const clock = new FakeClock(START);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  let n = 0;
  /** Adds a session of a card that has ended (an ended session is not live). */
  const session = (card: string, o: { verifier?: boolean; ended?: boolean } = {}): string => {
    const id = `s-${++n}`;
    store.insertSession({
      session_id: id,
      name: `${o.verifier ? "ver" : "eng"}:${card}:${n}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: dir,
      status: "running",
      started_at: START + n,
      ...(o.verifier ? { verifier: true } : {}),
    });
    if (o.ended !== false) store.recordSessionExit(id, null);
    return id;
  };
  const stop = (id: string, card: string): number => {
    const e = store.appendEvent("tick.wait-stop", {
      session: id,
      card,
      project: "p",
      until: null,
      reason: "waits",
      rule: "waiting",
      condition: { kind: "dependency", ref: "A-9" },
      started: START,
    });
    store.appendEvent("session.exit", { session: id, reason: "waiting", rule: "waiting" });
    return e;
  };
  const land = (card: string) => {
    fake.put(card, "In Progress", card, "", { milestone: "M4", milestoneOrder: 4, projectId: "p" });
    store.appendEvent("card.landed", { card, connection: "c", commit: "abc" });
  };
  const run = async () => {
    clock.advance(2 * 60 * 60_000);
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
      seams: {
        scan: never,
        raiseCap: never,
        spawn: never,
        worker: { live: never, stopUnit: never },
      },
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    let listed = 0;
    const real = store.listSessions.bind(store);
    store.listSessions = () => {
      listed++;
      return real();
    };
    const flags: FlagWritten[] = [];
    await landedNoVerifier(ctx, "p", flags);
    store.listSessions = real;
    return { listed, flagged: flags.map((f) => f.card).sort(), ctx };
  };
  return { store, session, stop, land, run };
}

for (const count of [300, 600]) {
  test(`${count} landed cards cost at most 3 session lists`, async () => {
    const w = world();
    const cards = Array.from({ length: count }, (_, i) => `A-${1000 + i}`);
    for (const c of cards) w.land(c);
    for (let i = 0; i < 50; i++) w.session(`E-${i}`);
    w.land("W-1");
    w.stop(w.session("W-1", { verifier: true }), "W-1");
    const r = await w.run();
    expect(r.listed).toBeLessThanOrEqual(3);
    expect(r.flagged).toEqual([...cards].sort());
  });
}

test("waitingVerifierCards holds only a card whose newest verifier has an open stop", async () => {
  const w = world();
  const cards = ["W-11", "W-12", "W-13", "W-14", "W-15", "W-16"];
  for (const c of cards) w.land(c);
  w.stop(w.session("W-11", { verifier: true }), "W-11");
  const resumed = w.stop(w.session("W-12", { verifier: true }), "W-12");
  w.store.appendEvent("session.resume", { session: "x", stop: resumed });
  const closed = w.stop(w.session("W-13", { verifier: true }), "W-13");
  w.store.appendEvent("tick.stop-closed", { stop: closed });
  const ended = w.session("W-14", { verifier: true });
  w.stop(ended, "W-14");
  w.store.moveSession(ended, w.store.getSession(ended)?.seq ?? 0, "ended", "card-closed", "test");
  w.stop(w.session("W-15", { verifier: true }), "W-15");
  w.session("W-15", { verifier: true });
  w.stop(w.session("W-16"), "W-16");

  const r = await w.run();
  // A namespace read, so a tree without the function fails by this assertion and not on import.
  const found = openWait.waitingVerifierCards?.({ store: w.store });
  const set = found ?? new Set<string>();
  expect(found === undefined ? "no function" : [...set]).toEqual(["W-11"]);
  for (const c of cards) expect(openWait.verifierWaits({ store: w.store }, c)).toBe(set.has(c));
  expect(r.flagged).toEqual(cards.filter((c) => c !== "W-11").sort());
});
