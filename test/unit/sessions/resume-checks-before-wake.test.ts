/** A resume starts its stopped worker VM last: after every check, and never for a row its worker does not know. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, ProviderConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import type { Placement } from "../../../src/sessions/place.ts";
import type { Relocator } from "../../../src/sessions/relocate.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const provider: ProviderConfig = {
  kind: "gce",
  project: "x",
  zone: "z",
  instance: "i",
  account: "a",
};
const SID = "00000000-0000-4000-8000-0000000000a1";
const T0 = 1_000_000_000;

type Opts = {
  /** The row's handle: `pending` is a launch that its worker never confirmed. */
  handle?: string;
  /** Whether the tracker shows the card Done, so the card-state check refuses. */
  done?: boolean;
  /** A running Engineer on the home machine, which has one slot. */
  fullHome?: boolean;
  /** Whether a second machine can take a move. */
  other?: boolean;
  /** Whether the home machine is running, with the row still running on it. */
  running?: boolean;
  /** Runs inside the start of the home machine, as a change that lands during the start. */
  duringStart?: (store: Store) => void;
};

function rig(o: Opts = {}) {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
  runner.status_.set(SID, o.running === true ? "running" : "stopped");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 1, engineers: false },
    w1: { slots: 1, ssh, provider, repos: { p1: ["/r/w1"] } },
    ...(o.other === false ? {} : { w2: { slots: 2, ssh, repos: { p1: ["/r/w2"] } } }),
  };
  const ensured: string[] = [];
  const moves: Placement[] = [];
  const relocate: Relocator = {
    reachable: async () => new Set(["w2"]),
    oldWork: async () => [],
    start: async (_row, to) => {
      moves.push(to);
      return ok({
        handle: "h2",
        cwd: `${to.repoPath}/.devd/worktrees/A-1`,
        branch: "devd/A-1",
        secretHash: "a".repeat(64),
        notes: [],
      });
    },
  };
  store.setMachinePower({
    machine: "w1",
    state: o.running === true ? "running" : "stopped",
    changed_at: 1,
    idle_polls: 0,
  });
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "w1",
    runtime: "claude",
    handle: o.handle ?? "h",
    cwd: "/r/w1/.devd/worktrees/A-1",
    status: "running",
    started_at: 1_000,
  });
  if (o.running !== true) store.recordSessionExit(SID, null);
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s",
    state_name: o.done === true ? "Done" : "In Progress",
    url: "u",
    refreshed_at: T0,
  });
  if (o.done === true) store.appendEvent("card.done", { card: "A-1", session: SID });
  if (o.fullHome === true)
    store.insertSession({
      session_id: "00000000-0000-4000-8000-0000000000b1",
      name: "eng:B-1",
      role: "engineer",
      card_id: "B-1",
      project: "p1",
      machine: "w1",
      runtime: "claude",
      handle: "h",
      cwd: "/r/w1/.devd/worktrees/B-1",
      status: "running",
      started_at: 1_000,
    });
  store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p1",
    to: "eng:A-1",
    text: "go on with the parser",
  });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    relocate,
    // Every call of `ensure` is recorded.
    ensure: async (alias) => {
      ensured.push(alias);
      o.duringStart?.(store);
      return ok(undefined);
    },
  };
  const pass = () => recoverSessionsLocked(deps);
  return { store, runner, ensured, moves, pass, deps };
}

describe("a gone row on a stopped home machine", () => {
  test("a Done card refuses before the start", async () => {
    const r = rig({ done: true });
    await r.pass();
    expect(r.ensured).toEqual([]);
    expect(r.runner.resumes).toEqual([]);
  });

  test("a full home with no other machine refuses before the start", async () => {
    const r = rig({ fullHome: true, other: false });
    const warnings = await r.pass();
    expect(r.ensured).toEqual([]);
    expect(r.runner.resumes).toEqual([]);
    expect(warnings.join("\n")).toContain("w1");
  });

  test("a row the worker never confirmed starts nothing and adds no row, on every pass", async () => {
    const r = rig({ handle: "pending" });
    for (let i = 0; i < 3; i++) await r.pass();
    expect(r.ensured).toEqual([]);
    expect(r.runner.resumes).toEqual([]);
    expect(r.moves).toEqual([]);
    expect(r.store.listSessions()).toHaveLength(1);
    expect(r.store.getSession(SID)?.machine).toBe("w1");
  });

  test("a card closed during the start is refused by the repeat check and starts no session", async () => {
    const r = rig({
      duringStart: (store) => {
        store.upsertTrackerCard({
          connection: "c",
          linear_id: LinearId.parse("A-1"),
          title: "t",
          state_id: "s",
          state_name: "Done",
          url: "u",
          refreshed_at: T0,
        });
        store.appendEvent("card.done", { card: "A-1", session: SID });
      },
    });
    await r.pass();
    expect(r.ensured).toEqual(["w1"]);
    expect(r.runner.resumes).toEqual([]);
  });

  test("a row its worker knows starts the home machine once and resumes", async () => {
    const r = rig();
    await r.pass();
    expect(r.ensured).toEqual(["w1"]);
    expect(r.runner.resumes).toEqual([SID]);
  });

  test("a running row on a running home machine is not started", async () => {
    const r = rig({ running: true });
    await r.pass();
    expect(r.ensured).toEqual([]);
    expect(r.runner.resumes).toEqual([]);
  });

  test("a gone row on a home the power record shows running still resumes", async () => {
    const r = rig();
    r.store.setMachinePower({ machine: "w1", state: "running", changed_at: 2, idle_polls: 0 });
    await r.pass();
    // `ensure` is idempotent for a running machine: it is called and starts nothing.
    expect(r.runner.resumes).toEqual([SID]);
  });
});
