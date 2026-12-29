/**
 * A pass that runs across an install of devd: a start refused because the devd on PATH is newer
 * is a wait (one `tick.deferral`), and the next pass starts the session. A lower version fails.
 */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally, tickProject } from "../../../src/tick/pass.ts";
import { startDir, startUnitName, writeStartResult } from "../../../src/tick/start-unit.ts";
import type { TickSeams } from "../../../src/tick/types.ts";
import { verifyLanded } from "../../../src/tick/verify-landed.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import * as landed from "../../helpers/verify-landed-world.ts";

const START = 1_800_000_000_000;
const CARD = "A-1";
const UPDATED =
  "devd spawn: refused, nothing was created: devd was updated: the devd on PATH is 0.9.1047, the running devd is 0.9.1046\n  devd-binary: detail\n    fix: x\n";
const LOWER =
  "devd spawn: refused, nothing was created: devd-binary\n  devd-binary: detail\n    fix: x\n";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const unused = async () => {
  throw new Error("unused");
};

function engineerWorld(withUnits: boolean) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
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
    projects: { p: { repo: "/r/p", connection: "c" } },
    tick: { auto_spawn: true },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 9, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const env = { HOME: dir, DEVD_HOME: dir, K: "key" };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  runner.probeLive = async () => ok(true);
  store.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "tl-p",
    cwd: "/unused",
    status: "running",
    started_at: START,
    secret_hash: "a".repeat(64),
  });
  fake.put(CARD, "Todo", `card ${CARD}`);
  store.addSpecReview({
    card_id: CARD,
    round: 1,
    verdict: "PASS",
    reply: "",
    draft_sha256: "0".repeat(64),
    draft: null,
  });
  seedSpecState(store, CARD, "PASS");
  const state = { stderr: UPDATED, exitCode: 1, calls: 0 };
  const launched: string[] = [];
  const seams: TickSeams = {
    worker: { live: unused, stopUnit: unused },
    scan: unused,
    raiseCap: unused,
    spawn: async () => {
      state.calls++;
      return {
        exitCode: state.exitCode,
        stdout: "",
        stderr: state.exitCode === 0 ? "" : state.stderr,
      };
    },
    ...(withUnits
      ? {
          startUnits: {
            units: {
              platform: "linux",
              launch: (r: { unit: string }) => {
                launched.push(r.unit);
                return true;
              },
              active: (): "live" => "live",
            },
            env,
            exe: ["devd"],
          },
        }
      : {}),
  };
  const pass = async (leftMs = 30_000): Promise<void> => {
    const calls = new TickCalls(clock, { budgetMs: leftMs });
    const ctx: SlotCtx = {
      config,
      env,
      tracker: factory,
      store,
      life: { clock, runner },
      calls,
      unlocked: <T>(body: () => Promise<T>) => body(),
      lockLost: null,
      failed: false,
      tally: newTally(),
      seams: calls.seams(seams),
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    await fillSlots(ctx, "p");
    clock.advance(60_000);
  };
  return { store, state, launched, pass, env };
}

/** What a refused start may leave: nothing but one deferral for the updated line. */
function counts(store: Store) {
  return {
    deferrals: store
      .eventsOfKind("tick.deferral")
      .filter((e) => e.data.stage === "spawn" && String(e.data.error).includes("devd was updated")),
    errors: store.eventsOfKind("tick.error"),
    blockers: store.listBlockers({ all: true }),
    opened: store.eventsOfKind("blocker.opened"),
    fails: store.eventsOfKind("tick.act").filter((e) => e.data.action === "fail"),
  };
}

describe("a start across an install of devd", () => {
  test("an Engineer start in the pass waits; the next pass starts the session", async () => {
    const w = engineerWorld(false);
    await w.pass();
    const c = counts(w.store);
    expect(c.deferrals).toHaveLength(1);
    expect(String(c.deferrals[0]?.data.error)).toContain("0.9.1047");
    expect(String(c.deferrals[0]?.data.error)).toContain("0.9.1046");
    expect(c.errors).toHaveLength(0);
    expect(c.blockers).toHaveLength(0);
    expect(c.opened).toHaveLength(0);
    expect(c.fails).toHaveLength(0);
    w.state.exitCode = 0;
    await w.pass();
    expect(w.store.eventsWithKey("tick.act", `spawn:${CARD}`)).toHaveLength(1);
    expect(counts(w.store).blockers).toHaveLength(0);
  });

  test("an Engineer start collected from its unit waits the same way", async () => {
    const w = engineerWorld(true);
    await w.pass(1_000);
    expect(w.launched).toHaveLength(1);
    const unit = startUnitName(w.env, {
      role: "engineer",
      verifier: false,
      id: CARD,
      project: "p",
      card: CARD,
    });
    writeStartResult(startDir(w.env, unit), { exitCode: 1, stderr: UPDATED });
    await w.pass(1_000);
    const c = counts(w.store);
    expect(c.deferrals).toHaveLength(1);
    expect(c.errors).toHaveLength(0);
    expect(c.blockers).toHaveLength(0);
    expect(c.fails).toHaveLength(0);
    // The next pass starts the card again, in a new unit, and that start works.
    await w.pass(1_000);
    expect(w.launched).toHaveLength(2);
    writeStartResult(startDir(w.env, unit), { exitCode: 0 });
    await w.pass(1_000);
    const after = counts(w.store);
    expect(w.store.eventsWithKey("tick.act", `spawn:${CARD}`)).toHaveLength(1);
    expect(after.deferrals).toHaveLength(1);
    expect(after.errors).toHaveLength(0);
    expect(after.blockers).toHaveLength(0);
    expect(after.fails).toHaveLength(0);
  });

  test("a lower version on PATH fails the start as before", async () => {
    const w = engineerWorld(false);
    w.state.stderr = LOWER;
    await w.pass();
    const c = counts(w.store);
    expect(c.deferrals).toHaveLength(0);
    expect(c.blockers.length).toBeGreaterThan(0);
  });

  test("a verifier start waits; a lower version fails it", async () => {
    const cases: [string, boolean][] = [
      [UPDATED, true],
      [LOWER, false],
    ];
    for (const [stderr, waits] of cases) {
      const w = landed.world();
      w.store.setCardStage("A-1", "todo", "in_progress", "seed", { connection: "c" });
      w.engineer();
      w.land(landed.C1);
      const real = w.ctx.seams.spawn;
      let refuse = true;
      Object.assign(w.ctx.seams, {
        spawn: async (argv: readonly string[], cwd: string) =>
          refuse ? { exitCode: 1, stdout: "", stderr } : real(argv, cwd),
      });
      const once = async () => {
        w.clock.advance(60_000);
        await tickProject("p", w.ctx, async (project, ctx) => {
          await verifyLanded(ctx, project, async () => {});
          return [];
        });
      };
      await once();
      const c = counts(w.store);
      if (waits) {
        expect(c.deferrals).toHaveLength(1);
        expect(c.errors).toHaveLength(0);
        expect(c.blockers.filter((b) => b.state === "open")).toHaveLength(0);
        refuse = false;
        await once();
        expect(w.spawned.length).toBeGreaterThan(0);
      } else {
        expect(c.deferrals).toHaveLength(0);
        expect(c.errors.length).toBeGreaterThan(0);
      }
    }
  });
});
