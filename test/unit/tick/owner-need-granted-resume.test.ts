/**
 * A need that devd granted resumes its Engineer through the met-need path, with the grant as the
 * message, once the session is stopped, and tells nobody. A live session is left alone.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { unsettledMetNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { holdOwnerNeeds, type ResumeStep } from "../../../src/tick/owner-need.ts";
import { newTally, recordAct, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

function rig(status: "running" | "gone") {
  const dir = tempDir();
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    machines: { hq: { slots: 1 } },
    maxEngineers: 1,
  };
  store.insertSession({
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "s1",
    cwd: "/w",
    status,
    started_at: 1,
  });
  // What `owner-need add --kind spend` stores for a grant: the need, the grant and the met event.
  const id = store.appendEvent("owner_need.added", {
    card: "A-1",
    what: "one more run",
    env: null,
    machine: "hq",
    project: "p",
    by: "s1",
    kind: "spend",
    resource: "image-run",
    usd: 1.5,
    cap: "image-provider",
  });
  store.appendEvent("spend.granted", {
    cap: "image-provider",
    usd: 1.5,
    card: "A-1",
    day: "2027-01-15",
    decision: "d-00000036",
    need: id,
  });
  store.appendEvent("owner_need.met", {
    need: id,
    card: "A-1",
    by: "devd",
    answer: "spend granted: 1.5 USD of image-provider, decision d-00000036",
  });
  const granted = { id };
  const runner = new StubRunner();
  const { factory } = fakeFactory({ c: new FakeTracker([]) });
  const told: string[] = [];
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: config.machines ?? {},
      maxEngineers: 1,
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ({ ok: true, value: undefined }),
    },
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 1 },
    tell: async (argv) => {
      told.push(`${String(argv[1])}: ${String(argv[2])}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const resumed: string[] = [];
  const resume: ResumeStep = async (c, project, s, message) => {
    resumed.push(message);
    recordAct(c, project, {
      key: s.key,
      card: s.card,
      session: s.session.session_id,
      action: "resume",
    });
  };
  return { ctx, store, resume, resumed, told, granted };
}

const settled = (store: Store) => store.eventsOfKind("owner_need.settled").length;

describe("the resume of a granted spend need", () => {
  test("stopped first: one resume with the grant as its message, then settled, nobody told", async () => {
    const r = rig("gone");
    await holdOwnerNeeds(r.ctx, "p", r.resume);
    await holdOwnerNeeds(r.ctx, "p", r.resume);
    expect(r.resumed).toEqual([
      `owner need ${r.granted.id} is met: spend granted: 1.5 USD of image-provider, decision d-00000036`,
    ]);
    expect(settled(r.store)).toBe(1);
    expect(r.told.filter((t) => !t.startsWith("em:"))).toEqual([]);
    expect(r.told).toEqual([]);
  });

  test("live first: nothing is sent and the need stays unsettled until the session stops", async () => {
    const r = rig("running");
    await holdOwnerNeeds(r.ctx, "p", r.resume);
    expect(r.resumed).toEqual([]);
    expect(settled(r.store)).toBe(0);
    expect(unsettledMetNeeds(r.store)).toHaveLength(1);
    r.store.recordSessionExit("s1", null);
    await holdOwnerNeeds(r.ctx, "p", r.resume);
    await holdOwnerNeeds(r.ctx, "p", r.resume);
    expect(r.resumed).toHaveLength(1);
    expect(settled(r.store)).toBe(1);
  });
});
