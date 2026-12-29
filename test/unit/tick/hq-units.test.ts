import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { MachineSession, SessionError } from "../../../src/sessions/runner.ts";
import { checkHqUnits } from "../../../src/tick/hq-units.ts";
import { tickCtx } from "../../helpers/send-sites/tick-kit.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const ABSENT = id(1);
const STOPPED = id(2);
const ENDED = id(3);
const CLOSED = id(4);
const RUNNING = id(5);
const UNRECORDED = id(6);
const VERIFIER = id(7);

/** A runner whose panes are the ids the test lists, apart from the loaded units. */
class Hq extends StubRunner {
  panes: string[] = [];
  failStops = 0;
  override async machineSessions() {
    return ok<MachineSession[]>(this.panes.map((sessionId) => ({ sessionId, name: null })));
  }
  override async stop(s: Parameters<StubRunner["stop"]>[0]) {
    if (this.failStops > 0) {
      this.failStops -= 1;
      this.stops.push(s.sessionId);
      return err<SessionError>({ kind: "stop-failed", detail: "stuck" });
    }
    return super.stop(s);
  }
}

function world() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  // The base commit has no `hq-units` stage: this fails by assertion there.
  expect(typeof checkHqUnits).toBe("function");
  const runner = new Hq();
  const base = tickCtx(store, clock);
  // The config has no `hq` entry.
  const ctx = { ...base, config: {}, life: { ...base.life, runner } };
  const add = (sid: string, name: string, card: string | null, over: object = {}) =>
    store.insertSession({
      session_id: sid,
      name,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: sid,
      cwd: tempDir(),
      status: "running",
      started_at: NOW - 1000,
      ...over,
    });
  return { clock, store, runner, ctx, add };
}

type World = ReturnType<typeof world>;

/** Rows: one stopped, one ended/done, one ended/card-closed, one running; an absent id too. */
function seed(w: World) {
  w.add(STOPPED, "eng:S-1", "S-1");
  w.store.recordSessionExit(STOPPED, "stop");
  w.add(ENDED, "eng:E-1", "E-1");
  w.store.recordSessionExit(ENDED, "done");
  w.add(CLOSED, "eng:C-1", "C-1");
  w.store.endCard("C-1", "done");
  w.add(RUNNING, "eng:R-1", "R-1");
  w.add(UNRECORDED, "eng:U-1", "U-1");
  w.store.recordSessionExit(UNRECORDED, null);
}

describe("the HQ unit stage", () => {
  test.each([29, 31])(
    "a unit of an absent, stopped or ended row, after %i minutes",
    async (minutes) => {
      const w = world();
      seed(w);
      w.runner.units = [ABSENT, STOPPED, ENDED, RUNNING, UNRECORDED];
      await checkHqUnits(w.ctx);
      // The unit of the ended/card-closed row is stopped in the pass of its first observation.
      w.runner.units.push(CLOSED);
      w.clock.advance(minutes * MIN);
      await checkHqUnits(w.ctx);
      const stopped = w.runner.stops.toSorted();
      if (minutes === 29) expect(stopped).toEqual([CLOSED]);
      else expect(stopped).toEqual([ABSENT, CLOSED, ENDED, STOPPED].toSorted());
      // A running row and a stopped/unrecorded row of an open card are never stopped.
      expect(stopped).not.toContain(RUNNING);
      expect(stopped).not.toContain(UNRECORDED);
    },
  );

  test("a second call inside 10 minutes lists nothing; the unit of a closed card goes at once", async () => {
    const w = world();
    seed(w);
    w.runner.units = [CLOSED];
    await checkHqUnits(w.ctx);
    expect(w.runner.stops).toEqual([CLOSED]);
    expect(w.runner.loadedCalls).toBe(1);
    w.clock.advance(9 * MIN);
    await checkHqUnits(w.ctx);
    expect(w.runner.loadedCalls).toBe(1);
    w.clock.advance(2 * MIN);
    await checkHqUnits(w.ctx);
    expect(w.runner.loadedCalls).toBe(2);
  });

  test("a unit that the list shows and neither scan sees is stopped after the grace time", async () => {
    const w = world();
    w.runner.units = [ABSENT];
    w.runner.panes = [];
    await checkHqUnits(w.ctx);
    expect(w.runner.stops).toEqual([]);
    w.clock.advance(31 * MIN);
    await checkHqUnits(w.ctx);
    expect(w.runner.stops).toEqual([ABSENT]);
  });

  test("a pane of an ended row is stopped after the grace time", async () => {
    const w = world();
    seed(w);
    w.runner.panes = [ENDED];
    await checkHqUnits(w.ctx);
    w.clock.advance(31 * MIN);
    await checkHqUnits(w.ctx);
    expect(w.runner.stops).toEqual([ENDED]);
  });

  test("a resume that wins the lock first leaves its unit", async () => {
    const w = world();
    seed(w);
    w.runner.units = [STOPPED];
    await checkHqUnits(w.ctx);
    w.clock.advance(31 * MIN);
    // The resume made the row running before the stage read the row again.
    w.store.markSessionResumed(STOPPED);
    await checkHqUnits(w.ctx);
    expect(w.runner.stops).toEqual([]);
    expect(w.store.getSession(STOPPED)?.state).toBe("running");
  });

  test("after a failed stop the spell stays open, an error is recorded and a later pass stops it", async () => {
    const w = world();
    seed(w);
    w.runner.units = [CLOSED];
    w.runner.failStops = 1;
    await checkHqUnits(w.ctx);
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(1);
    expect(w.store.eventsOfKind("session.orphan-stopped")).toHaveLength(0);
    w.clock.advance(10 * MIN);
    await checkHqUnits(w.ctx);
    expect(w.runner.stops).toEqual([CLOSED, CLOSED]);
    expect(w.store.eventsOfKind("session.orphan-stopped")).toHaveLength(1);
  });

  test("a failed list is a tick error", async () => {
    const w = world();
    w.runner.units = "systemd is down";
    await checkHqUnits(w.ctx);
    expect(w.store.eventsOfKind("tick.error")).toHaveLength(1);
    expect(w.runner.stops).toEqual([]);
  });

  test("a resume stops the active unit of its own stopped row and launches", async () => {
    const w = world();
    w.add(STOPPED, "eng:S-1", "S-1");
    w.store.recordSessionExit(STOPPED, "stop");
    w.runner.status_.set(STOPPED, "running");
    const res = await resumeSession({ session: STOPPED, message: undefined, env: {} }, w.ctx.life);
    expect(res.ok).toBe(true);
    expect(w.runner.stops).toEqual([STOPPED]);
    expect(w.runner.resumes).toEqual([STOPPED]);
    expect(w.store.getSession(STOPPED)?.state).toBe("running");
  });
});

describe("a running verifier with a stored PASS", () => {
  const COMMIT = "a".repeat(40);
  const NO_USAGE = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
  };

  /** A running verifier of A-1 that started on `COMMIT`. */
  function verifierWorld() {
    const w = world();
    w.add(VERIFIER, "ver:A-1", "A-1", { verifier: true });
    w.store.appendEvent("verify.started", {
      card: "A-1",
      commit: COMMIT,
      round: 1,
      seq: 1,
      session: VERIFIER,
    });
    w.runner.status_.set(VERIFIER, "running");
    w.clock.advance(MIN);
    return w;
  }

  const pass = (w: World, commit = COMMIT) => {
    expect(typeof w.store.moveSession).toBe("function");
    w.store.recordPmvVerdict(
      { card_id: CardId.parse("A-1"), commit_sha: commit, verdict: "PASS", criteria: "[]" },
      NO_USAGE,
    );
  };

  test("is moved to ended/done and stopped once, in the first pass that sees it", async () => {
    const w = verifierWorld();
    pass(w);
    await checkHqUnits(w.ctx);
    expect(w.store.getSession(VERIFIER)).toMatchObject({ state: "ended", substate: "done" });
    expect(w.runner.stops).toEqual([VERIFIER]);
    w.clock.advance(11 * MIN);
    await checkHqUnits(w.ctx);
    expect(w.runner.stops).toEqual([VERIFIER]);
  });

  test("is left running for a verdict of another commit", async () => {
    const w = verifierWorld();
    pass(w, "b".repeat(40));
    await checkHqUnits(w.ctx);
    expect(w.store.getSession(VERIFIER)?.state).toBe("running");
    expect(w.runner.stops).toEqual([]);
  });

  test("is left running for a verdict older than the start of the row", async () => {
    const w = world();
    w.add(VERIFIER, "ver:A-1", "A-1", { verifier: true, started_at: NOW + 5 * MIN });
    w.store.appendEvent("verify.started", {
      card: "A-1",
      commit: COMMIT,
      round: 1,
      seq: 1,
      session: VERIFIER,
    });
    pass(w);
    await checkHqUnits(w.ctx);
    expect(w.store.getSession(VERIFIER)?.state).toBe("running");
    expect(w.runner.stops).toEqual([]);
  });

  test("is left running when a reopen voided the verdict", async () => {
    const w = verifierWorld();
    pass(w);
    w.clock.advance(MIN);
    w.store.appendEvent("verify.reopened", { card: "A-1", by: "tl:p" });
    await checkHqUnits(w.ctx);
    expect(w.store.getSession(VERIFIER)?.state).toBe("running");
    expect(w.runner.stops).toEqual([]);
  });

  test("is left running while a wait of the verifier is open", async () => {
    const w = verifierWorld();
    pass(w);
    w.store.appendEvent("tick.wait-stop", {
      session: VERIFIER,
      card: "A-1",
      project: "p",
      until: null,
      reason: "wait",
      started: 1,
      rule: "waiting",
      hand: false,
      condition: { kind: "reply", ref: "999" },
    });
    await checkHqUnits(w.ctx);
    expect(w.store.getSession(VERIFIER)?.state).toBe("running");
    expect(w.runner.stops).toEqual([]);
  });
});

test("the source holds no `card-done` hold or orphan reason and no old closer", () => {
  const found = new Bun.Glob("**/*.ts").scanSync({ cwd: join(import.meta.dir, "../../../src") });
  const hits: string[] = [];
  for (const file of found) {
    const text = readFileSync(join(import.meta.dir, "../../../src", file), "utf8");
    if (/["']card-done["']/.test(text) || text.includes("closeBlockedSessionsOfDoneCard"))
      hits.push(file);
  }
  expect(hits).toEqual([]);
});
