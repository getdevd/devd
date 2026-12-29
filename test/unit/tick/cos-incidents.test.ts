/**
 * The two incidents that devd detects in code: each one is an event and an owner item in the
 * inbox of the chief of staff, once per interval, and never a line in the em pane.
 */
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { COS_INCIDENTS } from "../../../src/tick/cos-incidents.ts";
import { cosRig } from "../../helpers/cos-rig.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";

const MIN = 60_000;
const T0 = 1_800_000_000_000;

const WORLD = {
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K1",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { devd: { repo: "/r/o/devd", connection: "one" } },
  // A standalone install has the chief of staff alone, and raises no ops-gone incident.
  chief_of_staff: { alone: false },
};

type Rig = ReturnType<typeof cosRig>;

/** The real `devd poll` entry point over a fake session runner. */
async function poll(home: string, clock: FakeClock) {
  let err = "";
  const deps = {
    ...depsFor(
      { home, clock },
      () => {},
      (t) => {
        err += t;
      },
    ),
    runner: () => new StubRunner(),
  };
  const code = await main(["poll"], deps);
  return { code, err };
}

/** One incident: how a fixture meets its condition, and how a pass is run while it holds or not. */
type Case = {
  readonly name: string;
  readonly setup: (r: Rig) => void;
  /** Runs one pass; `bad` is true while the condition is to hold. */
  readonly pass: (r: Rig, bad: boolean) => Promise<unknown>;
  /** The passes (minutes after the start) that make the incident ripe. */
  readonly ripeAt: readonly number[];
};

const CASES: readonly Case[] = [
  {
    name: "hq-unreachable",
    setup: (r) => r.addEm(),
    pass: (r, bad) => r.pass(!bad),
    ripeAt: [0, 1],
  },
  {
    name: "ops-gone",
    setup: (r) => {
      r.addEm();
      r.store.insertSession({
        session_id: "ops1",
        name: "ops",
        role: "operator",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "claude",
        handle: "ops1",
        cwd: "/w",
        status: "gone",
        started_at: 1,
      });
    },
    pass: (r) => r.pass(),
    ripeAt: [0, 1],
  },
];

const events = (r: Rig) => r.store.eventsOfKind("tick.incident");
const items = (r: Rig) =>
  r.store
    .messagesOf(["em"])
    .filter((m) => m.from_addr === "poll" && m.message_class !== "machine-fix");
/** Everything devd typed into the em pane except the loop wake. */
const typedBesidesLoop = (r: Rig) => r.typed.filter((t) => t.text !== "audit loop");

test("the list has exactly two incidents", () => {
  expect(COS_INCIDENTS.map((i) => i.name)).toEqual(["hq-unreachable", "ops-gone"]);
});

for (const c of CASES) {
  test(`${c.name}: one event and one owner item while the notice is open, and nothing typed into the pane`, async () => {
    const r = cosRig(WORLD);
    c.setup(r);
    let last = 0;
    const at = async (minute: number) => {
      r.clock.advance((minute - last) * MIN);
      last = minute;
      await c.pass(r, true);
    };
    for (const m of c.ripeAt.slice(0, -1)) await at(m);
    expect(events(r)).toHaveLength(0);
    await at(c.ripeAt.at(-1) ?? 0);
    expect(events(r)).toHaveLength(1);
    expect(events(r)[0]?.data).toMatchObject({ incident: c.name });
    expect(items(r)).toHaveLength(1);
    expect(items(r)[0]?.message_class ?? "owner-decision").toBe("owner-decision");
    expect(r.store.openOwnerMessages().map((m) => m.id)).toContain(items(r)[0]?.id ?? -1);
    // A second pass inside the interval adds none.
    await at(last + 5);
    expect(events(r)).toHaveLength(1);
    expect(items(r)).toHaveLength(1);
    // A pass after the interval, the incident still present and its notice open, adds none.
    await at(last + 31);
    expect(events(r)).toHaveLength(1);
    expect(items(r)).toHaveLength(1);
    expect(typedBesidesLoop(r)).toEqual([]);
  });
}

test("one failing pass, one healthy pass and one failing pass raise nothing", async () => {
  const r = cosRig(WORLD);
  r.addEm();
  await r.pass(false);
  r.clock.advance(MIN);
  await r.pass(true);
  r.clock.advance(MIN);
  await r.pass(false);
  expect(events(r)).toHaveLength(0);
  expect(items(r)).toHaveLength(0);
});

test("a landing, a failed check and a stuck card raise nothing and type nothing", async () => {
  const r = cosRig(WORLD);
  r.addEm();
  r.store.insertSession({
    session_id: "e1",
    name: "eng:e1",
    role: "engineer",
    card_id: "e1",
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "e1",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  r.store.appendEvent("card.landed", { card: "A-1" });
  r.store.appendEvent("verify.failed", { card: "A-1" });
  r.store.appendEvent("session.stuck", { card: "A-1" });
  for (const m of [0, 1, 20]) {
    r.clock.advance(m * MIN);
    await r.pass();
  }
  expect(events(r)).toHaveLength(0);
  expect(items(r)).toHaveLength(0);
  expect(typedBesidesLoop(r)).toEqual([]);
});

test("a cleared incident keeps its last raise: a relapse inside the interval adds none", async () => {
  const r = cosRig(WORLD);
  r.addEm();
  const at = async (minute: number, trackerOk: boolean) => {
    r.clock.advance(minute * MIN - (r.clock.now() - T0));
    await r.pass(trackerOk);
  };
  await at(0, false);
  await at(1, false);
  expect(events(r)).toHaveLength(1);
  await at(2, true);
  await at(3, false);
  await at(4, false);
  expect(events(r)).toHaveLength(1);
  // After the interval the same incident, still present, is raised again.
  await at(40, false);
  expect(events(r)).toHaveLength(2);
});

/** A real `devd poll` of a home whose database is a corrupt file, then the restored file. */
test("a store that fails to open on two polls gives the event and the item once it opens again", async () => {
  const home = homeWith({ operator: { enabled: true }, projects: {}, claude_model: "fake" });
  const clock = new FakeClock(T0);
  const db = join(home, ".devd", "devd.db");
  const opened = Store.open(db, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.setOperatorOn(true);
  opened.value.close();
  const good = join(home, "good.db");
  renameSync(db, good);
  for (const ext of ["-wal", "-shm"]) rmSync(`${db}${ext}`, { force: true });
  writeFileSync(db, "this is not a database file, ".repeat(200));
  const read = () => {
    const s = Store.open(db, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  };
  // One failing poll leaves a count of one: no incident yet.
  clock.advance(MIN);
  expect((await poll(home, clock)).code).not.toBe(0);
  clock.advance(MIN);
  expect((await poll(home, clock)).code).not.toBe(0);
  const countFile = join(home, ".devd", "store-outage.json");
  expect(existsSync(countFile)).toBe(true);
  expect(JSON.parse(readFileSync(countFile, "utf8")).polls).toBe(2);
  rmSync(db);
  mkdirSync(join(home, ".devd"), { recursive: true });
  renameSync(good, db);
  clock.advance(MIN);
  await poll(home, clock);
  const store = read();
  try {
    expect(store.eventsOfKind("tick.incident")).toHaveLength(1);
    expect(store.eventsOfKind("tick.incident")[0]?.data).toMatchObject({
      incident: "hq-unreachable",
    });
    expect(
      store.messagesOf(["em"]).filter((m) => m.message_kind === "owner-decisions-open"),
    ).toHaveLength(1);
    // The count is cleared: another healthy poll adds nothing.
    clock.advance(MIN);
    await poll(home, clock);
    expect(store.eventsOfKind("tick.incident")).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("one failing poll, a healthy poll and one failing poll leave no incident", async () => {
  const home = homeWith({ operator: { enabled: true }, projects: {}, claude_model: "fake" });
  const clock = new FakeClock(T0);
  const db = join(home, ".devd", "devd.db");
  const opened = Store.open(db, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.setOperatorOn(true);
  opened.value.close();
  const good = join(home, "good.db");
  const swap = (corrupt: boolean) => {
    if (corrupt) {
      renameSync(db, good);
      for (const ext of ["-wal", "-shm"]) rmSync(`${db}${ext}`, { force: true });
      writeFileSync(db, "not a database ".repeat(300));
    } else {
      rmSync(db);
      renameSync(good, db);
    }
  };
  swap(true);
  clock.advance(MIN);
  await poll(home, clock);
  swap(false);
  clock.advance(MIN);
  await poll(home, clock);
  swap(true);
  clock.advance(MIN);
  await poll(home, clock);
  swap(false);
  clock.advance(MIN);
  await poll(home, clock);
  const s = Store.open(db, clock);
  if (!s.ok) throw new Error(s.error.kind);
  try {
    expect(s.value.eventsOfKind("tick.incident")).toHaveLength(0);
  } finally {
    s.value.close();
  }
});

test("a gone chief of staff that is being stopped keeps the incident state: no repeat per pass", async () => {
  const r = cosRig(WORLD);
  r.addEm();
  expect(r.store.markStopping("s-em", () => true)).toBe(true);
  expect(r.store.recordSessionExit("s-em", null)).toBe(true);
  expect(r.store.getSession("s-em")?.stopping_since).not.toBeNull();
  for (const m of [0, 1, 2, 3, 4]) {
    r.clock.advance(m === 0 ? 0 : MIN);
    await r.pass(false);
  }
  expect(events(r)).toHaveLength(1);
  expect(items(r)).toHaveLength(1);
});

test("a failed record keeps the store outage count for the next pass", async () => {
  const r = cosRig(WORLD);
  r.addEm();
  const file = join(r.dot, "store-outage.json");
  writeFileSync(file, JSON.stringify({ polls: 2, first_at: T0, last_at: T0 }));
  const real = r.store.appendEvent.bind(r.store);
  const spy = spyOn(r.store, "appendEvent").mockImplementation((...args) => {
    if (args[0] === "tick.incident") throw new Error("disk full");
    return real(...args);
  });
  await expect(r.pass()).rejects.toThrow("disk full");
  expect(existsSync(file)).toBe(true);
  spy.mockRestore();
  await r.pass();
  expect(events(r)).toHaveLength(1);
  expect(existsSync(file)).toBe(false);
});
