/** A refused Engineer resume backs off 60 s, doubling per refusal, up to 30 min. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const sid = (n: number) => `00000000-0000-4000-8000-0000000000d${n}`;

type Answer = string | null;

/** Refuses a resume with the reason set for its session, or accepts it on null. */
class Runner implements SessionRunner {
  answers = new Map<string, Answer>();
  calls: string[] = [];
  async resume(ref: { sessionId: string }) {
    this.calls.push(ref.sessionId);
    const a = this.answers.get(ref.sessionId) ?? null;
    const failed: SessionError =
      a?.startsWith("refused:") === true
        ? { kind: "sandbox-missing", detail: a.slice("refused:".length) }
        : { kind: "resume-failed", detail: a ?? "" };
    return a === null ? ok(undefined) : err(failed);
  }
  pane = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  activity = this.pane;
  start = this.pane;
  stop = this.pane;
  status = this.pane;
  usage = this.pane;
  buckets = this.pane;
  idle = this.pane;
  machineSessions = this.pane;
  outsideWork = this.pane;
  detach = this.pane;
  once = this.pane;
  sendKeys = this.pane;
}

function world(n = 1, path = join(tempDir(), "d.db"), clock = new FakeClock(START)) {
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new Runner();
  const config = join(tempDir(), "config.json");
  writeFileSync(config, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const loaded = loadConfig(config);
  if (!loaded.ok) throw new Error("config");
  for (let i = 1; i <= n; i++) {
    if (store.getSession(sid(i)) !== null) continue;
    insertOpen(store, {
      session_id: sid(i),
      name: `eng:A-${i}`,
      role: "engineer",
      card_id: `A-${i}`,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: START,
    });
    store.recordSessionExit(sid(i), null);
    store.appendEvent("ship.call", {
      card: `A-${i}`,
      outcome: "refused",
      reason: "rebase-conflict: x",
    });
    store.appendEvent("card.blocked", { card: `A-${i}`, session: sid(i), reason: "why" });
  }
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const rows = Array.from({ length: n }, (_, i) => ({
    card_id: `A-${i + 1}`,
    machine: "hq",
    attention: "blocked",
    blocked_reason: "why",
  }));
  const ctx = (): TickCtx => ({
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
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
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  /** One tick pass at `s` seconds after the start; returns the resume calls it made. */
  const pass = async (s: number, tick: () => TickCtx = ctx) => {
    const d = START + s * 1000 - clock.now();
    if (d > 0) clock.advance(d);
    const before = runner.calls.length;
    await produceRules("p", tick());
    return runner.calls.slice(before);
  };
  const refusals = () => store.eventsOfKind("session.resume-refused");
  return { store, runner, pass, ctx, refusals };
}

/** The seconds at which a pass, tried every 10 s up to `to`, made a call to session 1. */
async function callTimes(w: ReturnType<typeof world>, to: number): Promise<number[]> {
  const at: number[] = [];
  for (let s = 0; s <= to; s += 10) if ((await w.pass(s)).length > 0) at.push(s);
  return at;
}

const FULL = "machine full";

describe("resume backoff", () => {
  test("calls come at 0, 60 and 180 s, then the cap stops them", async () => {
    const w = world();
    w.runner.answers.set(sid(1), FULL);
    const at = await callTimes(w, 4000);
    expect(at).toEqual([0, 60, 180]);
  });

  test("the gap doubles per refusal up to 1800 s", () => {
    const w = world();
    const gaps: number[] = [];
    // The clock stands still, so each deadline is the wait of that refusal.
    for (let i = 0; i < 9; i++)
      gaps.push((w.store.recordResumeRefusal(sid(1), FULL).until - START) / 1000);
    expect(gaps).toEqual([60, 120, 240, 480, 960, 1800, 1800, 1800, 1800]);
  });

  test("identical refusals write one event; a new reason and a success each add one", async () => {
    const w = world();
    w.runner.answers.set(sid(1), FULL);
    for (const t of [0, 60]) expect(await w.pass(t)).toHaveLength(1);
    expect(w.refusals()).toHaveLength(1);
    w.runner.answers.set(sid(1), "stale");
    // The next deadline is 180 + 240 = 420: the gap continues the doubling.
    expect(await w.pass(180)).toHaveLength(1);
    expect(w.refusals()).toHaveLength(2);
    expect(w.store.resumeBackoff(sid(1))?.refusals).toBe(3);
    expect(w.store.resumeBackoff(sid(1))?.until).toBe(START + 420_000);
    // The cap holds the session; a person's resume clears the count.
    expect(await w.pass(420)).toHaveLength(0);
    w.store.clearResumeBackoff(sid(1));
    w.runner.answers.set(sid(1), null);
    expect(await w.pass(421)).toHaveLength(1);
    expect(w.store.resumeBackoff(sid(1))).toBeNull();
  });

  test("a success clears the state: the next refusal waits 60 s and writes an event", async () => {
    expect(typeof world().store.resumeBackoff).toBe("function");
    const w = world();
    w.runner.answers.set(sid(1), FULL);
    await w.pass(0);
    await w.pass(60);
    w.runner.answers.set(sid(1), null);
    expect(await w.pass(180)).toHaveLength(1);
    expect(w.store.resumeBackoff(sid(1))).toBeNull();
    // The Engineer blocks on the review cap again and its next resume is refused.
    w.store.recordSessionExit(sid(1), null);
    w.store.appendEvent("review.refused", { card: "A-1", reason: "cap-reached" });
    w.store.appendEvent("card.blocked", { card: "A-1", session: sid(1), reason: "cap" });
    w.runner.answers.set(sid(1), FULL);
    expect(await w.pass(181)).toHaveLength(1);
    expect(w.store.resumeBackoff(sid(1))).toMatchObject({ refusals: 1, until: START + 241_000 });
    expect(await w.pass(240)).toHaveLength(0);
    expect(await w.pass(241)).toHaveLength(1);
    expect(w.refusals()).toHaveLength(2);
  });

  test("only the last line of a reason counts", async () => {
    const w = world();
    w.runner.answers.set(sid(1), "slot 1\nmachine full");
    await w.pass(0);
    w.runner.answers.set(sid(1), "slot 2\nmachine full");
    await w.pass(60);
    expect(w.refusals()).toHaveLength(1);
    expect(w.store.resumeBackoff(sid(1))?.reason).toContain("machine full");
    expect(w.store.resumeBackoff(sid(1))?.reason).not.toContain("slot");
  });

  test("two Engineers keep their own deadlines and events", async () => {
    const w = world(2);
    w.runner.answers.set(sid(1), FULL);
    w.runner.answers.set(sid(2), "stale");
    expect(await w.pass(0)).toEqual([sid(1), sid(2)]);
    w.runner.answers.set(sid(2), null);
    expect(await w.pass(60)).toEqual([sid(1), sid(2)]);
    expect(await w.pass(61)).toEqual([]);
    expect(w.store.resumeBackoff(sid(2))).toBeNull();
    expect(await w.pass(180)).toEqual([sid(1)]);
    expect(w.refusals().map((e) => e.data.session)).toEqual([sid(1), sid(2)]);
    expect(w.store.resumeBackoff(sid(1))?.refusals).toBe(3);
  });

  test("a new tick over the same database keeps the deadline and the stored state", async () => {
    const path = join(tempDir(), "d.db");
    const clock = new FakeClock(START);
    const a = world(1, path, clock);
    a.runner.answers.set(sid(1), FULL);
    await a.pass(0);
    await a.pass(60);
    a.store.close();
    const b = world(1, path, clock);
    b.runner.answers.set(sid(1), FULL);
    expect(typeof b.store.resumeBackoff).toBe("function");
    expect(b.store.resumeBackoff(sid(1))).toEqual({
      refusals: 2,
      reason: `the session did not resume: ${FULL}`,
      until: START + 180_000,
    });
    expect(await b.pass(179)).toHaveLength(0);
    expect(await b.pass(180)).toHaveLength(1);
    expect(b.store.resumeBackoff(sid(1))?.refusals).toBe(3);
  });

  test("a refused result backs off 60 s and is called again at the deadline", async () => {
    const w = world();
    w.runner.answers.set(sid(1), "refused: sandbox gone");
    expect(await w.pass(0)).toHaveLength(1);
    expect(typeof w.store.resumeBackoff).toBe("function");
    expect(w.store.resumeBackoff(sid(1))?.refusals).toBe(1);
    expect(await w.pass(59)).toHaveLength(0);
    expect(await w.pass(60)).toHaveLength(1);
  });

  test("a refused result and a failed exit both back off; a success does not", async () => {
    expect(typeof world().store.resumeBackoff).toBe("function");
    const refused = world();
    refused.runner.answers.set(sid(1), FULL);
    await refused.pass(0);
    expect(refused.store.resumeBackoff(sid(1))?.refusals).toBe(1);
    const ok1 = world();
    expect(await ok1.pass(0)).toHaveLength(1);
    expect(ok1.store.resumeBackoff(sid(1))).toBeNull();
  });
});
