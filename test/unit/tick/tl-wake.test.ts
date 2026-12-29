import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { tlWakesFold } from "../../../src/core/folds/tl-wakes.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type EventRow, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { passReadyCards } from "../../helpers/ready-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the module inside the test, so a base without it fails by assertion. */
async function load() {
  const mod = await import("../../../src/tick/tl-wake.ts").catch(() => null);
  expect(mod?.wakeIdleTl).toBeDefined();
  expect(mod?.wakeSuppressed).toBeDefined();
  if (mod === null) throw new Error("tl-wake is missing");
  return mod;
}

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const ok: CommandResult = { exitCode: 0, stdout: "", stderr: "" };
const IDLE: readonly Record<string, unknown>[] = [];

/** Adds a TL session row `tl:<project>` idle for `idleS` seconds (null: it works). */
function seedTl(store: Store, project: string, idleS: number | null, id = `tl-${project}`) {
  store.insertSession({
    session_id: id,
    name: `tl:${project}`,
    role: "tl",
    card_id: null,
    project,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  if (idleS !== null) store.setIdleSince(id, NOW - idleS * 1000);
}

const machine = (host: string, slots = 1) => ({
  slots,
  ssh: { host, user: "u", key: "/k" },
  repos: { p: [`/${host}/p`], q: [`/${host}/q`] },
});

function world(
  machines: Config["machines"] = { hq: { slots: 4 }, w1: machine("w1") },
  tls: boolean = true,
) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" }, q: { repo: "/r", connection: "c" } },
    machines,
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  if (tls) {
    seedTl(store, "p", 120);
  }
  const fake = new FakeTracker(STATES);
  passReadyCards(store, fake, "Todo");
  const { factory } = fakeFactory({ c: fake });
  const told: string[][] = [];
  const mode: { tell: "ok" | "exit" | "throw" } = { tell: "ok" };
  const boxCounts = new Map<string, { n: number; cap: number }>();
  for (const [alias, m] of Object.entries(machines ?? {}))
    boxCounts.set(alias, { n: 0, cap: m.slots });
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    seams: { spawn: async () => ok },
    failed: false,
    tally: newTally(),
    boxCounts,
    tell: async (argv: readonly string[]) => {
      if (mode.tell === "throw") throw new Error("tell blew up");
      if (mode.tell === "exit") return { exitCode: 1, stdout: "", stderr: "queue full" };
      told.push([...argv]);
      return ok;
    },
  };
  const wakes = () => store.eventsOfKind("tick.act").filter((e) => e.data.action === "tlwake");
  const errors = () => store.eventsOfKind("tick.error");
  return { ctx, store, fake, told, mode, clock, wakes, errors, config, dir };
}

describe("wakeIdleTl", () => {
  test("sends one tell naming the card and the machine and writes one act", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Todo", "first");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.slice(0, 2)).toEqual(["tell", "tl:p"]);
    expect(w.told[0]?.[2]).toContain("A-1");
    expect(w.told[0]?.[2]).toContain("w1");
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-1:w1"]);
  });

  test("sends nothing when a condition is missing", async () => {
    const { wakeIdleTl } = await load();
    const quiet = async (w: ReturnType<typeof world>, rows: readonly Record<string, unknown>[]) => {
      await wakeIdleTl(w.ctx, "p", rows);
      expect(w.told).toEqual([]);
      expect(w.wakes()).toEqual([]);
    };
    const full = world({ hq: { slots: 4 }, w1: machine("w1", 1) });
    full.fake.put("A-1", "Todo", "first");
    full.store.insertSession({
      session_id: "e1",
      name: "eng:Z-1",
      role: "engineer",
      card_id: null,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    await quiet(full, IDLE);
    const noCard = world();
    await quiet(noCard, IDLE);
    const hasEng = world();
    hasEng.fake.put("A-1", "Todo", "first");
    hasEng.store.appendEvent("tick.act", { key: "spawn:A-1", action: "spawn", card: "A-1" });
    await quiet(hasEng, IDLE);
    const busy = world();
    busy.fake.put("A-1", "Todo", "first");
    busy.store.setIdleSince("tl-p", NOW - 59_000);
    await quiet(busy, IDLE);
    const other = world({ hq: { slots: 4 }, w1: machine("w1") }, false);
    other.fake.put("A-1", "Todo", "first");
    seedTl(other.store, "other", 500);
    await quiet(other, IDLE);
  });

  test("one tell per pass: first card, first machine; skips a card with an Engineer; per project", async () => {
    const { wakeIdleTl } = await load();
    const w = world({ hq: { slots: 4 }, w2: machine("w2"), w1: machine("w1") });
    w.fake.put("A-1", "Todo", "first");
    w.fake.put("A-2", "Todo", "second");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-1:w1"]);

    const v = world({ hq: { slots: 4 }, w1: machine("w1") });
    v.fake.put("A-1", "Todo", "first");
    v.fake.put("A-2", "Todo", "second");
    v.store.appendEvent("tick.act", { key: "spawn:A-1", action: "spawn", card: "A-1" });
    await wakeIdleTl(v.ctx, "p", IDLE);
    expect(v.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-2:w1"]);

    seedTl(v.store, "q", 90);
    await wakeIdleTl(v.ctx, "q", IDLE);
    expect(v.told).toHaveLength(2);
    expect(v.told[1]?.[1]).toBe("tl:q");
  });

  test("the same key is sent again only after 15 minutes", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Todo", "first");
    await wakeIdleTl(w.ctx, "p", IDLE);
    w.clock.advance(14 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    w.clock.advance(1 * MIN + 1);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(2);
  });

  test("a tell that exits non-zero or throws writes tlwake.failed and is sent again", async () => {
    const { wakeIdleTl } = await load();
    const hows: ("exit" | "throw")[] = ["exit", "throw"];
    for (const how of hows) {
      const w = world();
      w.fake.put("A-1", "Todo", "first");
      w.mode.tell = how;
      await wakeIdleTl(w.ctx, "p", IDLE);
      expect(w.told).toEqual([]);
      const failed = w.store.eventsOfKind("tlwake.failed");
      expect(failed.map((e) => e.data.key)).toEqual(["tlwake:p:A-1:w1"]);
      expect(w.errors()).toHaveLength(1);
      expect(w.ctx.failed).toBe(true);
      w.mode.tell = "ok";
      await wakeIdleTl(w.ctx, "p", IDLE);
      expect(w.told).toHaveLength(1);
    }
  });

  test("an act that cannot be written sends no tell and records the error", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Todo", "first");
    const real = w.store.appendEvent.bind(w.store);
    spyOn(w.store, "appendEvent").mockImplementation((kind, data) => {
      if (kind === "tick.act") throw new Error("disk full");
      return real(kind, data);
    });
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toEqual([]);
    expect(w.errors()).toHaveLength(1);
    expect(w.ctx.failed).toBe(true);
  });

  test("two calls started at once send one tell", async () => {
    const { wakeIdleTl } = await load();
    const w = world();
    w.fake.put("A-1", "Todo", "first");
    await Promise.all([wakeIdleTl(w.ctx, "p", IDLE), wakeIdleTl(w.ctx, "p", IDLE)]);
    expect(w.told).toHaveLength(1);
    expect(w.wakes()).toHaveLength(1);
  });
});

type World = ReturnType<typeof world>;
let seq = 0;
/** Records an Engineer (or another role) of `card` on `host`, stopped `after` ms from now. */
function stop(
  w: World,
  card: string,
  host: string,
  after = 1000,
  role: "engineer" | "groomer" = "engineer",
) {
  const id = `s${++seq}`;
  w.store.insertSession({
    session_id: id,
    name: role === "engineer" ? `eng:${card}` : `${role}:${card}`,
    role,
    card_id: card,
    project: "p",
    machine: host,
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: w.clock.now(),
  });
  w.clock.advance(after);
  w.store.recordSessionExit(id, "stop");
  return id;
}
const two = () => world({ hq: { slots: 4 }, w1: machine("w1"), w2: machine("w2") });
const named = (w: World, i = 0) => w.told[i]?.[2] ?? "";

describe("wakeIdleTl order", () => {
  test("a stopped In Progress card is named before a ready card, with its host", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "Todo", "ready");
    w.fake.put("A-2", "In Progress", "stopped");
    stop(w, "A-2", "w2");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    expect(named(w)).toContain("A-2");
    expect(named(w)).toContain("w2");
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-2:w2"]);
  });

  test("In Review comes before ready, and before In Progress", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "Todo", "ready");
    w.fake.put("A-2", "In Review", "review");
    stop(w, "A-2", "w1");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(named(w)).toContain("A-2");
    const v = two();
    v.fake.put("A-1", "Todo", "ready");
    v.fake.put("A-2", "In Review", "review");
    v.fake.put("A-3", "In Progress", "progress");
    stop(v, "A-2", "w1");
    stop(v, "A-3", "w1");
    await wakeIdleTl(v.ctx, "p", IDLE);
    expect(named(v)).toContain("A-2");
  });

  test("the card that stopped later comes first in each group", async () => {
    const { wakeIdleTl } = await load();
    for (const state of ["In Progress", "In Review"]) {
      const w = two();
      w.fake.put("A-1", state);
      w.fake.put("A-2", state);
      stop(w, "A-1", "w1", 1000);
      stop(w, "A-2", "w1", 5000);
      // A-1 stopped first; A-2 stopped later.
      await wakeIdleTl(w.ctx, "p", IDLE);
      expect(named(w)).toContain("A-2");
    }
  });

  test("equal stop times keep list order", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress");
    w.fake.put("A-2", "In Progress");
    const a = stop(w, "A-1", "w1", 0);
    const b = stop(w, "A-2", "w1", 0);
    expect(a).not.toBe(b);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(named(w)).toContain("A-1");
  });

  test("a card with a running Engineer is not named", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress");
    w.store.insertSession({
      session_id: "run",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "w2",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toEqual([]);
  });

  test("a full host skips its card; the next candidate is named, never on another host", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress");
    w.fake.put("A-2", "In Progress");
    stop(w, "A-2", "w2", 1000);
    stop(w, "A-1", "w1", 5000);
    w.store.insertSession({
      session_id: "busy",
      name: "eng:Z-1",
      role: "engineer",
      card_id: "Z-1",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-2:w2"]);
    // Only A-1 remains, on a full host: nothing is sent.
    const v = two();
    v.fake.put("A-1", "In Progress");
    stop(v, "A-1", "w1");
    v.store.insertSession({
      session_id: "busy",
      name: "eng:Z-1",
      role: "engineer",
      card_id: "Z-1",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    await wakeIdleTl(v.ctx, "p", IDLE);
    expect(v.told).toEqual([]);
    expect(v.wakes()).toEqual([]);
  });

  test("with every stopped card on a full host, a ready card is named on a free machine", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress");
    w.fake.put("A-2", "Todo");
    stop(w, "A-1", "w1");
    w.store.insertSession({
      session_id: "busy",
      name: "eng:Z-1",
      role: "engineer",
      card_id: "Z-1",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-2:w2"]);
    expect(named(w)).toBe(
      `devd tick: worker w2 has a free slot and A-2 is ready with no Engineer. Spawn it, or park it with the reason so the tick stops naming it: devd card park A-2 --reason "<why>".`,
    );
  });

  test("a stopped card with no session record is not named; ready cards still are", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toEqual([]);
    w.fake.put("A-2", "Todo");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(named(w)).toContain("A-2");
  });

  test("a newer session of another role does not change the host or the stop time", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress");
    w.fake.put("A-2", "In Progress");
    stop(w, "A-1", "w1", 1000);
    stop(w, "A-2", "w2", 2000);
    stop(w, "A-1", "w2", 9000, "groomer");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-2:w2"]);
    const v = two();
    v.fake.put("A-1", "In Progress");
    stop(v, "A-1", "w1", 1000);
    stop(v, "A-1", "w2", 1000, "groomer");
    await wakeIdleTl(v.ctx, "p", IDLE);
    expect(v.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-1:w1"]);
  });

  test("a newest Engineer record with no session.exit is skipped and the next card is named", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress");
    w.fake.put("A-2", "In Progress");
    stop(w, "A-2", "w2", 1000);
    w.store.insertSession({
      session_id: "noexit",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "gone",
      started_at: w.clock.now(),
    });
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-2:w2"]);
  });

  test("a card named once is skipped on any machine for 15 minutes; a failed tell names it again", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "Todo");
    w.fake.put("A-2", "Todo");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-1:w1"]);
    // w1 is now full and w2 is free: A-1 would go to w2, but it is still suppressed.
    w.store.insertSession({
      session_id: "busy",
      name: "eng:Z-1",
      role: "engineer",
      card_id: "Z-1",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    w.clock.advance(10 * MIN);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-1:w1", "tlwake:p:A-2:w2"]);
    w.clock.advance(5 * MIN + 1);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.wakes().at(-1)?.data.key).toBe("tlwake:p:A-1:w2");

    const f = two();
    f.fake.put("A-1", "In Progress");
    stop(f, "A-1", "w2");
    f.mode.tell = "exit";
    await wakeIdleTl(f.ctx, "p", IDLE);
    f.mode.tell = "ok";
    await wakeIdleTl(f.ctx, "p", IDLE);
    expect(f.told).toHaveLength(1);
    expect(named(f)).toContain("A-1");
  });
});

describe("stoppedCards pick", () => {
  /** A gone Engineer record of A-1. */
  function rec(w: World, id: string, host: string, startedAt: number) {
    w.store.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: host,
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "gone",
      started_at: startedAt,
    });
  }
  /** Logs a session.exit event of `id` at NOW + `at`. */
  function out(w: World, id: string, at: number) {
    w.store.appendEvent("session.exit", { session: id, at: NOW + at });
  }
  /** The listing of A-1 with the store's array order as is, then reversed. */
  async function both(w: World) {
    const mod = await import("../../../src/tick/tl-wake.ts");
    expect(mod.stoppedCards).toBeDefined();
    const { stoppedCards } = mod;
    const straight = stoppedCards(w.ctx, ["A-1"]);
    const real = w.store.listSessions.bind(w.store);
    const spy = spyOn(w.store, "listSessions").mockImplementation(() => real().reverse());
    const reversed = stoppedCards(w.ctx, ["A-1"]);
    spy.mockRestore();
    return { straight, reversed };
  }

  test("the record that started last wins, with its own exit time", async () => {
    const w = two();
    rec(w, "a", "w1", NOW);
    rec(w, "b", "w2", NOW + 1);
    out(w, "b", 3000);
    out(w, "a", 9000);
    // Exit order is the reverse of start order: A exits last, B exits first.
    const { straight } = await both(w);
    expect(straight).toEqual([{ card: "A-1", host: "w2", at: NOW + 3000 }]);
  });

  test("the store's array order does not change the pick", async () => {
    const w = two();
    rec(w, "a", "w1", NOW);
    rec(w, "b", "w2", NOW + 1);
    out(w, "b", 3000);
    out(w, "a", 9000);
    const { straight, reversed } = await both(w);
    expect(reversed).toEqual(straight);
    expect(reversed).toEqual([{ card: "A-1", host: "w2", at: NOW + 3000 }]);
  });

  test("a newest record with no session.exit is skipped and the older exit sets the time", async () => {
    const w = two();
    rec(w, "a", "w1", NOW);
    out(w, "a", 4000);
    w.store.insertSession({
      session_id: "c",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "w2",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "gone",
      started_at: NOW + 2,
    });
    const { straight, reversed } = await both(w);
    expect(straight).toEqual([{ card: "A-1", host: "w1", at: NOW + 4000 }]);
    expect(reversed).toEqual(straight);
  });

  test("a card with no Engineer record that has an exit event is not listed", async () => {
    const w = two();
    w.store.insertSession({
      session_id: "c",
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p",
      machine: "w2",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "gone",
      started_at: NOW,
    });
    const { straight, reversed } = await both(w);
    expect(straight).toEqual([]);
    expect(reversed).toEqual([]);
  });

  test("equal started_at: the higher row id wins in both array orders", async () => {
    const w = two();
    rec(w, "a", "w1", NOW);
    rec(w, "b", "w2", NOW);
    out(w, "b", 2000);
    out(w, "a", 8000);
    const { straight, reversed } = await both(w);
    expect(straight).toEqual([{ card: "A-1", host: "w2", at: NOW + 2000 }]);
    expect(reversed).toEqual(straight);
  });
});

describe("stoppedCards landing", () => {
  const SHA = "a".repeat(40);
  test("a landed stopped card is not listed and sends no wake", async () => {
    const { wakeIdleTl, stoppedCards } = await load();
    const w = two();
    w.fake.put("A-2", "In Review", "landed");
    stop(w, "A-2", "w1");
    w.store.recordLanding(CardId.parse("A-2"), SHA);
    expect(stoppedCards(w.ctx, ["A-2"])).toEqual([]);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toEqual([]);
  });

  test("an unlanded stopped card is still listed with the same wake text", async () => {
    const { wakeIdleTl, stoppedCards } = await load();
    const w = two();
    w.fake.put("A-2", "In Review", "stopped");
    stop(w, "A-2", "w1");
    expect(stoppedCards(w.ctx, ["A-2"]).map((s) => s.card)).toEqual(["A-2"]);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told[0]?.[2]).toBe(
      `devd tick: A-2 stopped with no Engineer. Its worktree is on w1, which has a free slot. Resume it there, or park it with the reason so the tick stops naming it: devd card park A-2 --reason "<why>".`,
    );
  });

  test("the wake names only the unlanded card", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-2", "In Review", "landed");
    w.fake.put("A-3", "In Review", "stopped");
    stop(w, "A-3", "w1");
    stop(w, "A-2", "w1");
    w.store.recordLanding(CardId.parse("A-2"), SHA);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    expect(named(w)).toContain("A-3");
    expect(named(w)).not.toContain("A-2");
  });

  test("a live session and a missing exit event are still not listed", async () => {
    const { stoppedCards } = await load();
    const w = two();
    w.store.insertSession({
      session_id: "live",
      name: "eng:A-4",
      role: "engineer",
      card_id: "A-4",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW,
    });
    w.store.insertSession({
      session_id: "noexit",
      name: "eng:A-5",
      role: "engineer",
      card_id: "A-5",
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "gone",
      started_at: NOW,
    });
    expect(stoppedCards(w.ctx, ["A-4", "A-5"])).toEqual([]);
  });
});

describe("wakeSuppressed", () => {
  const ev = (id: number, kind: string, at: number): EventRow => ({
    id,
    at,
    kind,
    data: { key: "tlwake:k", at },
  });
  /** The fold state of the events, as the store gives it. */
  const wakes = (events: readonly EventRow[]) => {
    const state = tlWakesFold.init();
    for (const e of events) tlWakesFold.step(state, e);
    return state;
  };
  test("orders by sequence and expires after 15 minutes", async () => {
    const { wakeSuppressed } = await load();
    expect(wakeSuppressed(wakes([ev(1, "tick.act", NOW)]), "tlwake:k", NOW + MIN)).toBe(true);
    expect(wakeSuppressed(wakes([ev(1, "tick.act", NOW)]), "tlwake:other", NOW + MIN)).toBe(false);
    expect(
      wakeSuppressed(
        wakes([ev(1, "tick.act", NOW), ev(2, "tlwake.failed", NOW + 1)]),
        "tlwake:k",
        NOW + MIN,
      ),
    ).toBe(false);
    expect(wakeSuppressed(wakes([ev(1, "tick.act", NOW)]), "tlwake:k", NOW + 15 * MIN)).toBe(false);
    // Equal timestamps: the failure was appended second.
    expect(
      wakeSuppressed(
        wakes([ev(1, "tick.act", NOW), ev(2, "tlwake.failed", NOW)]),
        "tlwake:k",
        NOW + MIN,
      ),
    ).toBe(false);
    // Append order wins over timestamps: a failure with an older time but a later sequence lifts it.
    expect(
      wakeSuppressed(
        wakes([ev(1, "tick.act", NOW + 5), ev(2, "tlwake.failed", NOW)]),
        "tlwake:k",
        NOW + MIN,
      ),
    ).toBe(false);
    // A failure with a newer time but an earlier sequence does not.
    expect(
      wakeSuppressed(
        wakes([ev(1, "tlwake.failed", NOW + 5), ev(2, "tick.act", NOW)]),
        "tlwake:k",
        NOW + MIN,
      ),
    ).toBe(true);
    // A new act after a failure suppresses again.
    expect(
      wakeSuppressed(
        wakes([ev(1, "tick.act", NOW), ev(2, "tlwake.failed", NOW), ev(3, "tick.act", NOW)]),
        "tlwake:k",
        NOW + MIN,
      ),
    ).toBe(true);
  });
});

describe("tick pass", () => {
  test("one pass sends one wake tell and a second pass at once sends none", async () => {
    await load();
    const w = world();
    w.fake.put("A-1", "Todo", "first");
    w.store.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
    const home = join(w.dir, ".devd");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ ...w.config, claude_model: "m" }));
    const rows = JSON.stringify({
      rows: [
        {
          session_id: "tl-1",
          name: "tl:p",
          state: "waiting-in-hook",
          attention: "quiet",
          idle_s: 100,
          tool_running: false,
          card_id: null,
          machine: "hq",
        },
      ],
    });
    const sent: string[][] = [];
    const deps: CliDeps = {
      clock: w.clock,
      env: { HOME: w.dir, K: "key" },
      cwd: w.dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: fakeFactory({ c: w.fake }).factory,
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => ({ exitCode: 0, stdout: rows, stderr: "" }),
          tell: async (argv) => {
            sent.push([...argv]);
            return ok;
          },
          raiseCap: async () => ok,
          // The spawn is refused, so the slot stays free and the card stays without an Engineer.
          spawn: async () => ({
            exitCode: 1,
            stdout: "",
            stderr:
              "devd spawn: refused: card A-1 waits for A-9 (In Progress); nothing was created\n",
          }),
          worker: {
            live: async () => ({
              ok: true,
              value: {
                result: "ok",
                sessions: [],
                foreign: [],
                load1: 0,
                cores: 1,
                box: { n: 0, cap: 1 },
              },
            }),
            stopUnit: async () => ({ ok: true, value: { result: "stopped", session_id: "s" } }),
          },
        },
      },
    };
    const life: LifecycleDeps = {
      store: w.store,
      clock: w.clock,
      runner: new StubRunner(),
      lockDir: join(home, "locks"),
      rolesDir: join(w.dir, "roles"),
    };
    await tickPass(deps, w.config, life, main);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.slice(0, 2)).toEqual(["tell", "tl:p"]);
    expect(sent[0]?.[2]).toContain("A-1");
    expect(sent[0]?.[2]).toContain("w1");
    expect(w.wakes().map((e) => e.data.key)).toEqual(["tlwake:p:A-1:w1"]);
    await tickPass(deps, w.config, life, main);
    expect(sent).toHaveLength(1);
  });
});

describe("operator stop holds a card", () => {
  const M1 = { projectId: "pr", milestone: "M1", milestoneOrder: 1 };
  const READY = (c: string) =>
    `devd tick: worker w1 has a free slot and ${c} is ready with no Engineer. Spawn it, or park it with the reason so the tick stops naming it: devd card park ${c} --reason "<why>".`;
  const GROOM = (c: string) =>
    `devd tick: worker w1 has a free slot and ${c} needs grooming: it has no passed spec review. Groom it, or park it with the reason so the tick stops naming it: devd card park ${c} --reason "<why>".`;

  /** Records a gone Engineer of `card` on w1 with the given stop actor (null: none). */
  function ended(w: World, card: string, actor: string | null) {
    const id = `op${++seq}`;
    w.store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: w.clock.now(),
    });
    w.clock.advance(1000);
    w.store.recordSessionExit(
      id,
      "stop",
      undefined,
      actor === null ? undefined : { actor, reason: "hold" },
    );
    return id;
  }

  test("a card stopped by the EM or the tick is not listed; a null actor is", async () => {
    const { stoppedCards } = await load();
    const w = two();
    ended(w, "A-1", "em:p");
    ended(w, "A-2", "tick");
    ended(w, "A-3", null);
    ended(w, "A-4", null);
    expect(stoppedCards(w.ctx, ["A-1", "A-2", "A-3", "A-4"]).map((s) => s.card)).toEqual([
      "A-4",
      "A-3",
    ]);
  });

  async function picks(w: World) {
    const mod = await load();
    const { connectionOf } = await import("../../../src/tick/finish.ts");
    const open = connectionOf(w.ctx, "p");
    if (open === null) throw new Error("no connection");
    const got = await mod.candidates(w.ctx, open, ["w1"], "p");
    if (got === null) throw new Error("tracker unreadable");
    return { mod, got };
  }

  test("ready then groom picks keep their order and wake text", async () => {
    const w = two();
    w.fake.put("A-1", "In Progress", "held");
    ended(w, "A-1", "em:p");
    w.fake.put("A-2", "Todo", "ready");
    w.fake.put("A-3", "Backlog", "groom", "", M1);
    const { mod, got } = await picks(w);
    expect(got.map((p) => p.card)).toEqual(["A-2", "A-3"]);
    expect(got.map((p) => mod.wakeText(p))).toEqual([
      `${READY("A-2")} Review A-3 first: it is the top draft without a spec review (devd review spec).`,
      GROOM("A-3"),
    ]);
  });

  test("markSessionResumed clears the hold", async () => {
    const w = two();
    w.fake.put("A-1", "In Progress", "held");
    const id = ended(w, "A-1", "em:p");
    expect((await picks(w)).got).toEqual([]);
    expect(w.store.markSessionResumed(id)).toBe(true);
    expect(w.store.listSessions().find((r) => r.session_id === id)?.stop_actor).toBeNull();
    w.clock.advance(1000);
    w.store.recordSessionExit(id, "stop");
    expect((await picks(w)).got.map((p) => p.card)).toEqual(["A-1"]);
  });

  test("an open ask that names a card holds it until an EM session answers", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress", "asking");
    ended(w, "A-1", null);
    w.fake.put("A-2", "Todo", "ready asking");
    w.fake.put("A-3", "Todo", "ready free");
    const ask = (card: string, to: string) =>
      w.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: `eng:${card}`,
        to,
        text: `q ${card}`,
        card_id: card,
      });
    const noCard = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng:A-3",
      to: "owner",
      text: "q",
    });
    const first = ask("A-1", "owner");
    ask("A-2", "em");
    w.store.insertSession({
      session_id: "em-session-id",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    w.fake.put("A-4", "Todo", "ready asking session");
    ask("A-4", "em-session-id");
    expect((await picks(w)).got.map((p) => p.card)).toEqual(["A-3"]);
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(named(w)).toContain("A-3");
    expect(named(w)).not.toContain("A-1");
    expect(named(w)).not.toContain("A-2");
    // The EM answers from its session id, not from the address the ask used.
    w.store.answerMessage(first, "em-session-id", "go on");
    expect(noCard).toBeGreaterThan(0);
    expect((await picks(w)).got.map((p) => p.card)).toEqual(["A-1", "A-3"]);
  });

  test("the idle TL is told the first ready card, never the held one", async () => {
    const { wakeIdleTl } = await load();
    const w = two();
    w.fake.put("A-1", "In Progress", "held");
    ended(w, "A-1", "em:p");
    w.fake.put("A-2", "Todo", "first");
    w.fake.put("A-3", "Todo", "second");
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    expect(named(w)).toContain("A-2");
    expect(w.told.some((t) => (t[2] ?? "").includes("A-1"))).toBe(false);
  });
});

describe("a stopped project TL holds its cards", () => {
  /** A gone Engineer of `card` in `project` on w1; with `exits`, it has a session.exit. */
  function engineer(w: World, card: string, project: string, exits: boolean) {
    const id = `ps${++seq}`;
    w.store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project,
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: exits ? "running" : "gone",
      started_at: w.clock.now(),
    });
    w.clock.advance(1000);
    if (exits) w.store.recordSessionExit(id, "stop");
    return id;
  }

  /** Starts a `tl:<project>` session; it is the newest one of that name. */
  function tl(w: World, project: string) {
    const id = `tl${++seq}`;
    w.clock.advance(1000);
    w.store.insertSession({
      session_id: id,
      name: `tl:${project}`,
      role: "tl",
      card_id: null,
      project,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: w.clock.now(),
    });
    return id;
  }

  const listed = async (w: World) => (await load()).stoppedCards(w.ctx, ["A-1"]).map((s) => s.card);

  test("stop holds the card; another exit reason or a newer running TL does not", async () => {
    const w = two();
    engineer(w, "A-1", "q", true);
    const first = tl(w, "q");
    expect(await listed(w)).toEqual(["A-1"]);
    w.store.recordSessionExit(first, "stop");
    expect(await listed(w)).toEqual([]);
    const second = tl(w, "q");
    expect(await listed(w)).toEqual(["A-1"]);
    w.store.recordSessionExit(second, "idle");
    expect(w.store.newestSessionNamed("tl:q")?.exit_reason).toBe("idle");
    expect(await listed(w)).toEqual(["A-1"]);
  });

  test("the hold follows the row that gives the pick, not the newest row", async () => {
    const w = two();
    engineer(w, "A-1", "p", true);
    engineer(w, "A-1", "q", false);
    w.store.recordSessionExit("tl-p", "stop");
    tl(w, "q");
    expect(await listed(w)).toEqual([]);

    const v = two();
    engineer(v, "A-1", "q", true);
    engineer(v, "A-1", "p", false);
    v.store.recordSessionExit("tl-p", "stop");
    tl(v, "q");
    expect(await listed(v)).toEqual(["A-1"]);
  });

  test("candidates drops the resume pick while the TL is stopped", async () => {
    const w = two();
    w.fake.put("A-1", "In Progress", "stopped");
    engineer(w, "A-1", "q", true);
    const picks = async () => {
      const mod = await load();
      const { connectionOf } = await import("../../../src/tick/finish.ts");
      const open = connectionOf(w.ctx, "p");
      if (open === null) throw new Error("no connection");
      const got = await mod.candidates(w.ctx, open, ["w1"], "p");
      if (got === null) throw new Error("tracker unreadable");
      return got.map((p) => ({ card: p.card, resume: p.resume }));
    };
    const first = tl(w, "q");
    expect(await picks()).toEqual([{ card: "A-1", resume: true }]);
    w.store.recordSessionExit(first, "stop");
    expect(await picks()).toEqual([]);
    tl(w, "q");
    expect(await picks()).toEqual([{ card: "A-1", resume: true }]);
  });
});

describe("wakeIdleTl and the box ledger", () => {
  const engineer = (store: Store, machine: string) =>
    store.insertSession({
      session_id: "e1",
      name: "eng:Z-1",
      role: "engineer",
      card_id: null,
      project: "p",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });

  /** A pass that has read no worker yet, and a `live` that answers with this reply. */
  function pass(answer: { n: number; cap: number } | "fails") {
    const w = world({ hq: { slots: 4 }, w1: machine("w1", 2) });
    w.fake.put("A-1", "Todo", "first");
    engineer(w.store, "w1");
    const calls: string[] = [];
    const ctx: SlotCtx = {
      ...w.ctx,
      boxCounts: new Map(),
      seams: {
        spawn: async () => ok,
        worker: {
          live: async (alias: string) => {
            calls.push(alias);
            if (answer === "fails")
              return { ok: false, error: { kind: "bad-reply", detail: "down" } };
            return {
              ok: true,
              value: { result: "ok", sessions: [], foreign: [], load1: 0, cores: 1, box: answer },
            };
          },
          stopUnit: async () => ({ ok: true, value: { result: "stopped", session_id: "s" } }),
        },
      },
    };
    return { w, ctx, calls };
  }

  test("a live reply of 2/2 with one devd Engineer gives room 0 and no tell", async () => {
    const { wakeIdleTl } = await load();
    const fin = await import("../../../src/tick/finish.ts");
    expect(fin.readBoxes).toBeDefined();
    const { workerRoom, readBoxes } = fin;
    const { w, ctx, calls } = pass({ n: 2, cap: 2 });
    await readBoxes(ctx);
    expect(workerRoom(ctx, "p").room).toBe(0);
    await wakeIdleTl(ctx, "p", IDLE);
    expect(w.told).toEqual([]);
    expect(calls).toEqual(["w1"]);
  });

  test("a live reply of 1/2 with one devd Engineer leaves room and the tell goes out", async () => {
    const { wakeIdleTl } = await load();
    const { w, ctx } = pass({ n: 1, cap: 2 });
    await wakeIdleTl(ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
  });

  test("a worker that did not answer is unknown: room 0, no tell, and one call", async () => {
    const { wakeIdleTl } = await load();
    const { workerRoom } = await import("../../../src/tick/finish.ts");
    const { w, ctx, calls } = pass("fails");
    await wakeIdleTl(ctx, "p", IDLE);
    await wakeIdleTl(ctx, "p", IDLE);
    expect(w.told).toEqual([]);
    expect(workerRoom(ctx, "p").room).toBe(0);
    expect(calls).toEqual(["w1"]);
  });

  test("at 1/2 the release card is named before another ready card", async () => {
    const { wakeIdleTl } = await load();
    const w = world({ hq: { slots: 4 }, w1: machine("w1", 2) });
    w.fake.put("A-1", "Todo", "first");
    w.fake.put("A-2", "Todo", "Release 0.9.26");
    w.ctx.boxCounts?.set("w1", { n: 1, cap: 2 });
    await wakeIdleTl(w.ctx, "p", IDLE);
    expect(w.told).toHaveLength(1);
    expect(w.told[0]?.[2]).toContain("A-2");
    expect(w.told[0]?.[2]).not.toContain("A-1");
  });
});
