/** A new start waits while a blocked Engineer of the project waits for a resume slot. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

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

type Kind = "cap" | "ask" | "unread" | "done" | "scope" | "user";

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
  second?: boolean;
  /** The pass has made all its act lookups, so a blocked row is deferred. */
  deferred?: boolean;
}) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: { slots: o.slots, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    ...(o.second === true
      ? {
          w2: {
            slots: 1,
            ssh: { host: "h", user: "u", key: "/k" },
            repos: { p: ["/w2/p"], q: ["/w2/q"] },
          },
        }
      : {}),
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
    projects: { p: { repo: "/r", connection: "c" }, q: { repo: "/q", connection: "c" } },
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
  o.waiting.forEach((kind, i) => {
    const n = 50 + i;
    const card = `A-${n}`;
    add(n, card, "gone");
    fake.put(card, kind === "done" ? "Done" : "In Progress", `waiting ${n}`);
    if (kind === "done") store.appendEvent("card.done", { card });
    if (kind === "user") {
      insertOpen(store, {
        session_id: sid(90),
        name: "tl:p",
        role: "tl",
        card_id: null,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: "h",
        cwd: "/r",
        status: "running",
        started_at: START,
      });
      store.recordSessionExit(sid(90), "stop");
    }
    if (kind === "scope") {
      fake.descriptions.set(card, "## Decided\n\nD1 | scope: src/a.ts | topic: t | reason: r\n");
      store.appendEvent("review.call", { card, outcome: "FAIL", paths: ["src/b.ts"] });
      store.appendEvent("tick.deferral", {
        project: "p",
        card,
        stage: "scope-hold",
        error: "scope-hold",
        paths: ["src/b.ts"],
      });
    }
    const plain = kind === "ask";
    if (plain) store.appendEvent("ship.call", { card, outcome: "refused", reason: "other" });
    else store.appendEvent("review.refused", { card, reason: "cap-reached" });
    store.appendEvent("card.blocked", { card, session: sid(n), reason: plain ? "why" : "cap" });
    if (kind === "ask")
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: `eng:${card}`,
        to: "tl:p",
        text: "q",
      });
    rows.push({
      project: "p",
      card_id: card,
      machine: "w1",
      attention: "blocked",
      blocked_reason: "cap",
      unread_count: kind === "unread" ? 1 : 0,
    });
  });
  for (let i = 0; i < o.ready; i++) fake.put(`B-${i + 1}`, "Todo", `ready ${i + 1}`);
  let scanning = "p";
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
  const calls = new TickCalls(clock);
  if (o.deferred === true) for (let i = 0; i < 40; i++) calls.takeLookup(40);
  const ctx: TickCtx = {
    ...(o.deferred === true ? { calls } : {}),
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: rows.filter((r) => r.project === scanning) }),
        stderr: "",
      }),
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
  const tick = async (project = "p") => {
    scanning = project;
    await produceRules(project, ctx);
    return { resumed: runner.resumed.length, spawned: spawned.length };
  };
  return { tick, runner, spawned };
}

describe("a waiting blocked Engineer keeps the slot", () => {
  test("a cap-blocked Engineer that finds no slot leaves the ready card unstarted", async () => {
    // Its own machine is full, but another machine has a free slot for a new start.
    const w = world({ running: 1, slots: 1, waiting: ["cap"], ready: 1, second: true });
    expect(await w.tick()).toEqual({ resumed: 0, spawned: 0 });
  });

  test("a cap-blocked Engineer takes the one free slot before the ready card", async () => {
    const w = world({ running: 0, slots: 1, waiting: ["cap"], ready: 1 });
    expect(await w.tick()).toEqual({ resumed: 1, spawned: 0 });
  });

  test("with no waiting row the ready card is started", async () => {
    const w = world({ running: 0, slots: 1, waiting: [], ready: 1 });
    expect(await w.tick()).toEqual({ resumed: 0, spawned: 1 });
  });

  test("a user-stopped TL prevents a fresh start", async () => {
    const w = world({ running: 0, slots: 1, waiting: ["user"], ready: 1 });
    expect((await w.tick()).spawned).toBe(0);
  });

  const alone: Kind[] = ["ask", "unread", "done", "scope"];
  for (const kind of alone) {
    test(`a blocked row with ${kind} alone does not stop the ready card`, async () => {
      const w = world({ running: 1, slots: 1, waiting: [kind], ready: 1, second: true });
      const out = await w.tick();
      expect(out.resumed).toBe(0);
      expect(out.spawned).toBe(1);
    });
  }

  test("a waiting row of project A does not stop a ready card of project B", async () => {
    const w = world({ running: 1, slots: 1, waiting: ["cap"], ready: 1, second: true });
    expect(await w.tick("p")).toEqual({ resumed: 0, spawned: 0 });
    expect(await w.tick("q")).toEqual({ resumed: 0, spawned: 1 });
  });

  test("a blocked row left unread by a deferred lookup keeps the slot", async () => {
    const w = world({
      running: 1,
      slots: 1,
      waiting: ["cap"],
      ready: 1,
      second: true,
      deferred: true,
    });
    expect(await w.tick("p")).toEqual({ resumed: 0, spawned: 0 });
  });

  test("a held blocked row left unread by a deferred lookup does not keep the slot", async () => {
    const w = world({
      running: 1,
      slots: 1,
      waiting: ["ask"],
      ready: 1,
      second: true,
      deferred: true,
    });
    expect(await w.tick("p")).toEqual({ resumed: 0, spawned: 1 });
  });

  test("a scope-held row left unread by a deferred lookup does not keep the slot", async () => {
    const w = world({
      running: 1,
      slots: 1,
      waiting: ["scope"],
      ready: 1,
      second: true,
      deferred: true,
    });
    expect(await w.tick("p")).toEqual({ resumed: 0, spawned: 1 });
  });

  test("the same waiting row stops a ready card of its own project", async () => {
    const w = world({ running: 1, slots: 1, waiting: ["cap"], ready: 1, second: true });
    expect(await w.tick("p")).toEqual({ resumed: 0, spawned: 0 });
  });
});
