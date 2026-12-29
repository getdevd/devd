/** A free slot goes to a resume or an unblocked Engineer before a new spawn. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

const START = 1_800_000_000_000;
const sid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

class Runner extends StubRunner {
  resumeFails = false;
  resumed: string[] = [];
  attempted: string[] = [];
  override async resume(ref: { sessionId: string }) {
    this.attempted.push(ref.sessionId);
    if (this.resumeFails) {
      const failed: SessionError = { kind: "resume-failed", detail: "boom" };
      return err(failed);
    }
    this.resumed.push(ref.sessionId);
    return ok(undefined);
  }
}

type Kind = "resume" | "unblocked";

/**
 * `running` Engineers hold slots on the worker; each name in `waiting` is a gone Engineer
 * that needs a resume; `ready` cards wait for a spawn. The worker has `slots` slots and the
 * Engineer cap is 4.
 */
function world(o: {
  running: number;
  slots: number;
  waiting: Kind[];
  ready: number;
  finished?: boolean;
}) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: o.slots, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
  };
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
    projects: { p: { repo: "/r", connection: "c" } },
    tick: { auto_spawn: true },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  const { factory } = fakeFactory({ c: fake });
  const runner = new Runner();
  const add = (n: number, card: string, status: "running" | "gone") => {
    insertOpen(store, {
      session_id: sid(n),
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "w1",
      runtime: "fake",
      handle: "h",
      cwd: `/w1/p-${n}`,
      status: "running",
      started_at: START,
    });
    if (status === "gone") store.recordSessionExit(sid(n), null);
  };
  for (let i = 0; i < o.running; i++) {
    add(i + 1, `R-${i + 1}`, "running");
    runner.status_.set(sid(i + 1), "running");
  }
  const rows: Record<string, unknown>[] = [];
  if (o.finished === true) {
    fake.put("R-1", "Done", "finished");
    rows.push({
      card_id: "R-1",
      machine: "w1",
      state: "running",
      attention: "ok",
      idle_s: 100_000,
      tool_running: false,
    });
  }
  o.waiting.forEach((kind, i) => {
    const n = 50 + i;
    const card = `A-${n}`;
    add(n, card, "gone");
    fake.put(card, "In Progress", `waiting ${n}`);
    const reason = kind === "resume" ? "why" : "waits for A-9";
    store.appendEvent("ship.call", {
      card,
      outcome: "refused",
      reason: kind === "resume" ? "rebase-conflict: x" : "other",
    });
    store.appendEvent("card.blocked", { card, session: sid(n), reason });
    rows.push({ card_id: card, machine: "w1", attention: "blocked", blocked_reason: reason });
  });
  fake.put("A-9", "Done", "dependency");
  for (let i = 0; i < o.ready; i++) fake.put(`B-${i + 1}`, "Todo", `ready ${i + 1}`);
  const spawned: string[] = [];
  addLiveTl(store, ["p", "q"], clock.now(), runner);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const tick = async () => {
    await produceRules("p", ctx);
    return { resumed: runner.resumed.length, spawned: spawned.length };
  };
  return { tick, runner, spawned };
}

describe("slot order", () => {
  const kinds: Kind[] = ["resume", "unblocked"];
  for (const kind of kinds) {
    test(`with one free slot a ${kind} Engineer is resumed and the ready card is not spawned`, async () => {
      const w = world({ running: 0, slots: 1, waiting: [kind], ready: 1 });
      expect(await w.tick()).toEqual({ resumed: 1, spawned: 0 });
    });

    test(`with two free slots a ${kind} Engineer and a ready card both start`, async () => {
      const w = world({ running: 0, slots: 2, waiting: [kind], ready: 1 });
      expect(await w.tick()).toEqual({ resumed: 1, spawned: 1 });
    });

    test(`with three running and one free slot a ${kind} Engineer takes it: the total is 4`, async () => {
      const w = world({ running: 3, slots: 4, waiting: [kind], ready: 1 });
      expect(await w.tick()).toEqual({ resumed: 1, spawned: 0 });
    });

    test(`with four running and spare slots a ${kind} Engineer is not resumed and nothing is spawned`, async () => {
      const w = world({ running: 4, slots: 6, waiting: [kind], ready: 1 });
      expect(await w.tick()).toEqual({ resumed: 0, spawned: 0 });
      expect(w.runner.attempted).toEqual([]);
    });
  }

  test("the Engineer cap holds when the worker has more slots than the cap", async () => {
    const w = world({ running: 4, slots: 6, waiting: [], ready: 1 });
    expect(await w.tick()).toEqual({ resumed: 0, spawned: 0 });
  });

  test("a slot freed by stopping a finished Engineer in the same tick goes to a resume first", async () => {
    const w = world({ running: 1, slots: 1, waiting: ["resume"], ready: 1, finished: true });
    expect(await w.tick()).toEqual({ resumed: 1, spawned: 0 });
  });

  test("with only a ready card and one free slot it is spawned", async () => {
    const w = world({ running: 0, slots: 1, waiting: [], ready: 1 });
    expect(await w.tick()).toEqual({ resumed: 0, spawned: 1 });
  });

  test("with two free slots, two waiting Engineers and a ready card both resume and nothing is spawned", async () => {
    const w = world({ running: 0, slots: 2, waiting: ["resume", "unblocked"], ready: 1 });
    expect(await w.tick()).toEqual({ resumed: 2, spawned: 0 });
  });

  test("a failed resume leaves the slot to the ready card, and the total stays within 4", async () => {
    const w = world({ running: 3, slots: 4, waiting: ["resume"], ready: 1 });
    w.runner.resumeFails = true;
    expect(await w.tick()).toEqual({ resumed: 0, spawned: 1 });
    expect(w.runner.attempted).toEqual([sid(50)]);
  });
});
