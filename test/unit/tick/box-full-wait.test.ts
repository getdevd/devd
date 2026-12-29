/** A box-full refusal of a tick spawn or resume is a wait: no tick.error. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { type LifecycleDeps, resumeSessionLocked } from "../../../src/sessions/lifecycle.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import type { SlotLedger } from "../../../src/sessions/slots.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { routedTransport } from "../../helpers/fake-worker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards, seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const SID = "00000000-0000-4000-8000-0000000000d1";
const FULL = "box full: 2/2: a,external";

/** A ledger whose count the test sets; `take` refuses while the count is at the cap. */
function ledger() {
  const state = { n: 2, cap: 2, takes: 0, unreadable: false };
  const slots: SlotLedger = {
    take: async () => {
      state.takes++;
      return err({ kind: "full", detail: FULL });
    },
    occupancy: async () => ok({ n: state.n, cap: state.cap }),
    releaseNamed: () => {},
    serverPid: async () => null,
  };
  return { state, slots };
}

describe("box-full wait", () => {
  test("a remote worker reply of box-full is the full flag's text", async () => {
    const mod = await import("../../../src/remote/worker.ts");
    const is = "isBoxFullReason" in mod ? mod.isBoxFullReason : undefined;
    expect(is).toBeDefined();
    expect(is?.(`refused box-full: ${FULL}. Valid: a free slot. Next: wait`)).toBe(true);
    expect(is?.("refused box-full: bad box cap: abc. Valid: x")).toBe(false);
    expect(is?.("could not start on w1: no repo")).toBe(false);
  });

  describe("resume", () => {
    /** A crashed Engineer on `machine`; `hq` refuses through the ledger, `w1` as a worker reply does. */
    function resumeWorld(machine: "hq" | "w1") {
      const dir = tempDir();
      const keyFile = join(dir, "linear.key");
      writeFileSync(keyFile, "key\n");
      const machines: NonNullable<Config["machines"]> = {
        hq: { slots: 4 },
        w1: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
      };
      const config: Config = {
        linear: { key_file: keyFile },
        connections: {
          c: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "K",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo: "/r", connection: "c" } },
        machines,
        maxEngineers: 4,
      };
      const clock = new FakeClock(START);
      const opened = Store.open(join(dir, "devd.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      const fake = new FakeTracker([
        { id: "s-todo", name: "Todo" },
        { id: "s-progress", name: "In Progress" },
        { id: "s-review", name: "In Review" },
        { id: "s-done", name: "Done", type: "completed" },
      ]);
      passTodoCards(fake, (f) => f(store));
      fake.put("A-1", "In Progress", "crashed");
      insertOpen(store, {
        session_id: SID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine,
        runtime: "fake",
        handle: "h",
        cwd: tempDir(),
        status: "running",
        started_at: START,
      });
      store.recordSessionExit(SID, null);
      const l = ledger();
      let runnerCalls = 0;
      // The real worker client reads a failed reply from the worker, as the real transport gives it.
      const client = workerClient(
        routedTransport((call) => {
          // The status read before a resume of a stopped row is no resume call.
          if (call.argv.includes("resume")) runnerCalls++;
          return ran(
            0,
            `${JSON.stringify({ result: "failed", reason: `refused box-full: ${FULL}. Valid: x` })}\n`,
          );
        }),
      );
      const local = new StubRunner();
      const runner = runnerFor("w1", client, local);
      const life: LifecycleDeps = {
        store,
        clock,
        runner: local,
        runnerFor: () => runner,
        machines,
        maxEngineers: 4,
        lockDir: join(dir, "locks"),
        rolesDir: tempDir(),
        ...(machine === "hq" ? { slots: l.slots } : {}),
      };
      const row = {
        project: "p",
        card_id: "A-1",
        machine,
        attention: "gone",
        exit_reason: null,
        blocked_reason: null,
        unread_count: 0,
      };
      const ctx: TickCtx = {
        config,
        tracker: fakeFactory({ c: fake }).factory,
        unlocked: async (body) => body(),
        lockLost: null,
        store,
        life,
        version: "0.0.0",
        env: { HOME: dir, K: "key" },
        seams: {
          scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [row] }), stderr: "" }),
          raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
          worker: {
            live: async () => {
              if (l.state.unreadable) throw new Error("no answer");
              return ok({
                result: "ok",
                sessions: [],
                foreign: [],
                load1: 0,
                cores: 1,
                box: { n: l.state.n, cap: l.state.cap },
              });
            },
            stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
          },
        },
        escalation: { to: [], afterTicks: 1 },
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        tally: newTally(),
        resumed: { landed: false },
        failed: false,
      };
      // A pass reads the worker count anew, through the worker live call.
      const pass = async (wait = true) => {
        ctx.boxCounts = new Map();
        await produceRules("p", ctx);
        if (wait) clock.advance(2 * 3_600_000);
      };
      const calls = () => (machine === "hq" ? l.state.takes : runnerCalls);
      return { store, l, pass, calls, life };
    }

    test("a worker box-full reply reaches the tick with the full flag set", async () => {
      const w = resumeWorld("w1");
      const res = await resumeSessionLocked(
        { session: SID, message: "m", env: {}, exact: true },
        w.life,
      );
      expect(res.ok).toBe(false);
      expect(!res.ok && res.error.kind === "session" ? res.error.full : undefined).toBe(true);
      w.store.close();
    });

    test("a freed slot is tried at once, inside the time backoff", async () => {
      const w = resumeWorld("hq");
      await w.pass(false);
      w.l.state.n = 1;
      await w.pass(false);
      expect(w.calls()).toBe(2);
      w.store.close();
    });

    test("an unreadable worker count keeps the wait", async () => {
      const w = resumeWorld("w1");
      await w.pass();
      w.l.state.unreadable = true;
      await w.pass();
      await w.pass();
      expect(w.calls()).toBe(1);
      w.l.state.unreadable = false;
      w.l.state.n = 1;
      await w.pass();
      expect(w.calls()).toBe(2);
      w.store.close();
    });

    const machines: readonly ("hq" | "w1")[] = ["hq", "w1"];
    for (const machine of machines) {
      test(`a box-full refusal on ${machine} writes no tick.error, and waits while the count holds`, async () => {
        const w = resumeWorld(machine);
        await w.pass();
        expect(w.calls()).toBe(1);
        expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
        await w.pass();
        await w.pass();
        expect(w.calls()).toBe(1);
        expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
        w.l.state.n = 1;
        await w.pass();
        expect(w.calls()).toBe(2);
        expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
        w.store.close();
      });
    }
  });

  describe("spawn", () => {
    function spawnWorld() {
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
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo: "/r/p", connection: "c" } },
        tick: { auto_spawn: true },
        machines: {
          hq: { slots: 4 },
          w1: {
            slots: 9,
            ssh: { host: "h", user: "u", key: "/k" },
            repos: { p: ["/w1/p"] },
          },
        },
      };
      const clock = new FakeClock(START);
      const opened = Store.open(join(dir, "devd.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      const fake = new FakeTracker([
        { id: "s-todo", name: "Todo" },
        { id: "s-progress", name: "In Progress" },
        { id: "s-review", name: "In Review" },
        { id: "s-done", name: "Done", type: "completed" },
      ]);
      fake.put("A-1", "Todo", "card A-1");
      store.addSpecReview({
        card_id: "A-1",
        round: 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: "0".repeat(64),
        draft: null,
      });
      seedSpecState(store, "A-1", "PASS");
      const l = ledger();
      l.state.n = 1;
      const spawned: string[] = [];
      const ctx: SlotCtx = {
        config,
        env: { HOME: dir, K: "key" },
        tracker: fakeFactory({ c: fake }).factory,
        store,
        life: { clock, runner: addLiveTl(store, ["p"], clock.now()) },
        boxCounts: new Map(),
        unlocked: <T>(body: () => Promise<T>) => body(),
        lockLost: null,
        failed: false,
        tally: newTally(),
        seams: {
          worker: {
            live: async () =>
              ok({
                result: "ok",
                sessions: [],
                foreign: [],
                load1: 0,
                cores: 1,
                box: { n: l.state.n, cap: l.state.cap },
              }),
            stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
          },
          spawn: async (argv: readonly string[]) => {
            spawned.push(String(argv[3]));
            return {
              exitCode: 1,
              stdout: "",
              stderr: `devd spawn: refused box-full: ${FULL}. Valid: x\n`,
            };
          },
        },
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      };
      return { store, l, spawned, ctx };
    }

    test("a box-full refusal writes no tick.error", async () => {
      const w = spawnWorld();
      await fillSlots(w.ctx, "p");
      expect(w.spawned).toEqual(["A-1"]);
      expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
      expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
      // The external session now holds the last slot: the next passes make no call.
      w.l.state.n = 2;
      for (let i = 0; i < 2; i++) {
        w.ctx.boxCounts = new Map();
        await fillSlots(w.ctx, "p");
      }
      expect(w.spawned).toEqual(["A-1"]);
      w.l.state.n = 1;
      w.ctx.boxCounts = new Map();
      await fillSlots(w.ctx, "p");
      expect(w.spawned).toEqual(["A-1", "A-1"]);
      expect(w.store.eventsOfKind("tick.error")).toHaveLength(0);
      w.store.close();
    });
  });
});
