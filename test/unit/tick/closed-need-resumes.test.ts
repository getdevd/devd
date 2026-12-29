/**
 * A need the EM closed resumes its stopped Engineer once, with the reason, and tells the TL nothing.
 * A met need still resumes it and tells the TL. Done, out-of-scope, parked, held and later-resumed
 * cards get no resume.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { closeOwnerNeed, meetOwnerNeed } from "../../../src/core/owner-need.ts";
import type { Owns } from "../../../src/core/scope.ts";
import { Store } from "../../../src/core/store.ts";
import { holdOwnerNeeds, type ResumeStep } from "../../../src/tick/owner-need.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally, recordAct, type TickCtx } from "../../../src/tick/pass.ts";
import { resumeStep } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { strictScope } from "../../helpers/scope.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

function rig(status: "running" | "gone", owns: Owns = { teams: "A" }) {
  const dir = tempDir();
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  if (owns.projects !== undefined) strictScope(store);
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
    projects: { p: { repo: "/r", connection: "c", owns } },
    machines: { hq: { slots: 1 } },
    maxEngineers: 1,
  };
  store.useScope(config);
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s",
    state_name: "Todo",
    url: "u",
    refreshed_at: 1,
    item: JSON.stringify({ id: "A-1", project: null, milestone: null, labels: [] }),
  });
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
  const id = store.appendEvent("owner_need.added", {
    card: "A-1",
    what: "a staging key",
    env: null,
    machine: "hq",
    project: "p",
    by: "s1",
    kind: "credential",
    resource: "k",
  });
  const need = { id };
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
    // A real resume leaves the session live, so a second need waits for it to stop.
    store.markSessionResumed(s.session.session_id);
    recordAct(c, project, {
      key: s.key,
      card: s.card,
      session: s.session.session_id,
      action: "resume",
    });
  };
  return { ctx, store, resume, resumed, told, need, clock };
}

const pass = async (r: ReturnType<typeof rig>) => holdOwnerNeeds(r.ctx, "p", r.resume);
const close = (r: ReturnType<typeof rig>) => {
  r.clock.advance(1000);
  expect(closeOwnerNeed(r.store, r.need.id, "em", "the key is moot")).toBe(true);
  r.clock.advance(1000);
};
const real: ResumeStep = (c, p, x, m, cause) => resumeStep(c, p, x, m, cause);
const tlTold = (r: ReturnType<typeof rig>) => r.told.filter((t) => t.startsWith("tl:"));

describe("the resume of a closed need", () => {
  test("one resume with the reason, none on the next pass, the TL is told nothing", async () => {
    const r = rig("gone");
    close(r);
    await pass(r);
    await pass(r);
    expect(r.resumed).toHaveLength(1);
    expect(r.resumed[0]).toContain("the key is moot");
    expect(r.resumed[0]).toContain("closed");
    expect(tlTold(r)).toEqual([]);
  });

  test("a met need resumes once and tells the TL once", async () => {
    const r = rig("gone");
    meetOwnerNeed(r.store, r.need.id, "owner");
    await pass(r);
    await pass(r);
    expect(r.resumed).toHaveLength(1);
    expect(tlTold(r)).toHaveLength(1);
  });

  test("a Done card gets no resume", async () => {
    const r = rig("gone");
    close(r);
    r.store.setCardStage("A-1", "todo", "done", "test");
    await pass(r);
    expect(r.resumed).toEqual([]);
  });

  test("a card outside the scope gets no resume", async () => {
    const r = rig("gone", { projects: "other" });
    close(r);
    await pass(r);
    expect(r.resumed).toEqual([]);
  });

  test("an Engineer resumed after the close gets no resume", async () => {
    const r = rig("gone");
    close(r);
    r.store.markSessionResumed("s1");
    await pass(r);
    expect(r.resumed).toEqual([]);
  });

  test("a parked card waits for the unpark, then resumes once", async () => {
    const r = rig("gone");
    close(r);
    recordPark(r.store, { card: "A-1", project: "p", reason: "hold", by: "owner", until: null });
    await holdOwnerNeeds(r.ctx, "p", real);
    expect(r.resumed).toEqual([]);
    expect(r.store.hasTickActAfter(0, `owner-need-resume:${r.need.id}`, "resume")).toBe(false);
    r.store.appendEvent("card.unparked", { card: "A-1", project: "p" });
    await pass(r);
    await pass(r);
    expect(r.resumed).toHaveLength(1);
  });

  test("a second need that is not met holds the resume until it is met", async () => {
    const r = rig("gone");
    const second = r.store.appendEvent("owner_need.added", {
      card: "A-1",
      what: "another key",
      env: null,
      machine: "hq",
      project: "p",
      by: "s1",
      kind: "credential",
      resource: "k2",
    });
    close(r);
    await pass(r);
    expect(r.resumed).toEqual([]);
    meetOwnerNeed(r.store, second, "owner");
    await pass(r);
    await pass(r);
    expect(r.resumed).toHaveLength(1);
  });
});
