import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { stopFinished } from "../../../src/tick/finish.ts";
import { openWaitStops } from "../../../src/tick/open-wait.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tickCtx } from "../../helpers/send-sites/tick-kit.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const CARD = "A-1";
const OTHER = "A-2";
const RUNNING = "00000000-0000-4000-8000-000000000001";
const STOPPED = "00000000-0000-4000-8000-000000000002";
const VERIFIER = "00000000-0000-4000-8000-000000000003";
const OTHER_SESSION = "00000000-0000-4000-8000-000000000004";
const ENDED = "00000000-0000-4000-8000-000000000005";

const CONNECTION: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const config: Config = {
  connections: { c: CONNECTION },
  projects: { p: { repo: "/r/x/one", connection: "c" } },
};
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];

function open(clock: FakeClock): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  // The base commit has no `endCard`: this fails by assertion there.
  expect(typeof opened.value.endCard).toBe("function");
  return opened.value;
}

function add(store: Store, id: string, name: string, card: string, verifier = false): void {
  const row = {
    session_id: id,
    name,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: id,
    cwd: "/w",
    status: "running",
    started_at: NOW - 10_000,
  } satisfies Parameters<Store["insertSession"]>[0];
  if (verifier) store.insertSession({ ...row, verifier: true });
  else store.insertSession(row);
}

/** The seeds of C2: three sessions of the card, an open stop, two asks and four backoff rows. */
function seed(store: Store) {
  // The running Engineer is older, so the stop of the newer stopped one stays open.
  add(store, RUNNING, `eng:${CARD}-run`, CARD);
  add(store, STOPPED, `eng:${CARD}`, CARD);
  store.recordSessionExit(STOPPED, "stop");
  store.appendEvent("tick.wait-stop", {
    session: STOPPED,
    card: CARD,
    project: "p",
    until: null,
    reason: "wait",
    started: 1,
    rule: "exit",
    hand: false,
    condition: { kind: "reply", ref: "999" },
  });
  add(store, VERIFIER, `ver:${CARD}`, CARD, true);
  const fromSession = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: RUNNING,
    to: "tl:p",
    text: "which way?",
  });
  const toCard = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "tl:p",
    to: "em",
    text: "card question",
    card_id: CARD,
  });
  for (const key of [CARD, RUNNING]) store.recordRepairFailure(key);
  for (const key of [CARD, RUNNING]) store.recordResumeRefusal(key, "no room");
  return { fromSession, toCard };
}

function other(store: Store) {
  add(store, ENDED, `eng:${OTHER}`, OTHER);
  store.recordSessionExit(ENDED, "done");
  add(store, OTHER_SESSION, `eng:${OTHER}`, OTHER);
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: OTHER_SESSION,
    to: "tl:p",
    text: "other",
  });
  store.recordRepairFailure(OTHER);
  store.recordResumeRefusal(OTHER_SESSION, "no room");
  return ask;
}

function counts(store: Store, ...keys: string[]) {
  return keys.map((k) => [store.repairBackoffUntil(k) !== null, store.resumeBackoff(k) !== null]);
}

test("endCard ends every session, ask and backoff of the card, once, and nothing else", () => {
  const clock = new FakeClock(NOW);
  const store = open(clock);
  const { fromSession, toCard } = seed(store);
  const otherAsk = other(store);
  const before = new Map(store.listSessions().map((s) => [s.session_id, s.seq]));
  expect(openWaitStops({ store }).has(STOPPED)).toBe(true);

  const ended = store.endCard(CARD, "done");

  expect(ended.toSorted()).toEqual([RUNNING, STOPPED, VERIFIER].toSorted());
  for (const id of [RUNNING, STOPPED, VERIFIER]) {
    expect(store.getSession(id)).toMatchObject({
      state: "ended",
      substate: "card-closed",
      seq: (before.get(id) ?? 0) + 1,
    });
  }
  expect(openWaitStops({ store }).has(STOPPED)).toBe(false);
  expect(store.getMessage(fromSession)?.close_reason).toBe("card-finished");
  expect(store.getMessage(toCard)?.close_reason).toBe("card-finished");
  expect(counts(store, CARD, RUNNING)).toEqual([
    [false, false],
    [false, false],
  ]);
  expect(store.eventsOfKind("card.ended")).toHaveLength(1);
  expect(store.eventsOfKind("card.ended")[0]?.data).toMatchObject({ card: CARD, how: "done" });
  // Another card, and a session that was already ended, stay as they were.
  expect(store.getMessage(otherAsk)?.closed_at).toBeNull();
  expect(counts(store, OTHER, OTHER_SESSION)).toEqual([
    [true, false],
    [false, true],
  ]);
  expect(store.getSession(OTHER_SESSION)).toMatchObject({ state: "running", seq: 1 });
  expect(store.getSession(ENDED)).toMatchObject({ state: "ended", substate: "done" });

  // A second call writes nothing.
  const events = store.listEvents().length;
  expect(store.endCard(CARD, "done")).toEqual([]);
  expect(store.listEvents()).toHaveLength(events);
  store.close();
});

test("a write that fails halfway leaves every row, ask and backoff as before", () => {
  const clock = new FakeClock(NOW);
  const store = open(clock);
  const { fromSession, toCard } = seed(store);
  const sessions = store.listSessions();
  const write = store.appendEvent.bind(store);
  store.appendEvent = (kind: string, data: Record<string, never>) => {
    if (kind === "card.ended") throw new Error("event write failed");
    return write(kind, data);
  };
  expect(() => store.endCard(CARD, "done")).toThrow("event write failed");
  expect(store.listSessions()).toEqual(sessions);
  expect(store.getMessage(fromSession)?.closed_at).toBeNull();
  expect(store.getMessage(toCard)?.closed_at).toBeNull();
  expect(counts(store, CARD, RUNNING)).toEqual([
    [true, true],
    [true, true],
  ]);
  store.close();
});

test("the tick read of a canceled card ends it through endCard and raises no error later", async () => {
  const clock = new FakeClock(NOW);
  const store = open(clock);
  const { toCard } = seed(store);
  other(store);
  const tracker = new FakeTracker(STATES);
  tracker.put(CARD, "Canceled", "A card");
  const ctx = tickCtx(store, clock, {
    config,
    env: { K: "key" },
    tracker: fakeFactory({ c: tracker }).factory,
  });
  // A scan row of a machine that has no session of the card: the read that finds the cancel.
  const row = {
    card_id: CARD,
    machine: "m2",
    state: "running",
    attention: "quiet",
    idle_s: 10_000,
    tool_running: false,
  };
  await stopFinished(ctx, "p", [row]);

  expect(store.eventsOfKind("card.ended")).toHaveLength(1);
  expect(store.eventsOfKind("card.ended")[0]?.data).toMatchObject({ card: CARD, how: "canceled" });
  for (const id of [RUNNING, STOPPED, VERIFIER])
    expect(store.getSession(id)).toMatchObject({ state: "ended", substate: "card-closed" });
  expect(store.getMessage(toCard)?.close_reason).toBe("card-finished");
  expect(counts(store, CARD, RUNNING)).toEqual([
    [false, false],
    [false, false],
  ]);
  for (let pass = 0; pass < 10; pass++) {
    clock.advance(60_000);
    await stopFinished(ctx, "p", [row]);
  }
  expect(
    store.eventsOfKind("tick.error").filter((e) => String(e.data.error).includes("no session for")),
  ).toEqual([]);
  expect(store.eventsOfKind("tick.resume-held")).toEqual([]);
  expect(store.eventsOfKind("card.ended")).toHaveLength(1);
  store.close();
});
