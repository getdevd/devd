import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { machineIdle } from "../../../src/machines/idle.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import { unitName } from "../../../src/sessions/claude/launch.ts";
import type {
  MachineSession,
  SessionError,
  SessionRef,
  SessionRunner,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";

import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const X = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const unexpected = async (): Promise<never> => {
  throw new Error("devd worker stop-unit may only list and stop");
};

/** A runner whose machine shows `shown`; `stop` removes X from it unless `stays` is set. */
class UnitRunner implements SessionRunner {
  shown: string[] = [X];
  stays = false;
  failList: number | null = null;
  failStop = false;
  /** The unit ended by itself and left a process that still lists the id until swept. */
  ended = false;
  failSweep = false;
  readonly swept: SessionRef[] = [];
  readonly log: string[] = [];
  readonly stops: SessionRef[] = [];
  /** Runs between the stop and the second list. */
  betweenStopAndList: () => Promise<void> = async () => {};
  start = unexpected;
  resume = unexpected;
  status = unexpected;
  usage = unexpected;
  buckets = unexpected;
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  outsideWork = unexpected;
  detach = unexpected;
  once = unexpected;
  #lists = 0;

  async machineSessions(): Promise<Result<MachineSession[], SessionError>> {
    this.#lists += 1;
    this.log.push(`list ${this.#lists}`);
    if (this.#lists === 2) await this.betweenStopAndList();
    if (this.failList === this.#lists) return err({ kind: "status-failed", detail: "list boom" });
    return ok(this.shown.map((sessionId) => ({ sessionId, name: null })));
  }

  async stop(session: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.log.push("stop");
    this.stops.push(session);
    if (this.failStop) return err({ kind: "stop-failed", detail: "stop boom" });
    if (this.ended) return ok("already-ended");
    if (!this.stays) this.shown = this.shown.filter((id) => id !== session.sessionId);
    return ok("stopped");
  }

  async sweep(session: SessionRef): Promise<Result<number, SessionError>> {
    this.log.push("sweep");
    this.swept.push(session);
    if (this.failSweep) return err({ kind: "sweep-failed", detail: "sweep boom" });
    this.shown = this.shown.filter((id) => id !== session.sessionId);
    return ok(1);
  }
}

/** A clock whose first sleep runs `onSleep`, so a held lock can be freed while the verb waits. */
class WaitClock extends FakeClock {
  onSleep: (() => void) | null = null;
  override sleep(ms: number): Promise<void> {
    const f = this.onSleep;
    this.onSleep = null;
    f?.();
    return super.sleep(ms);
  }
}

function setup(row?: Partial<NewSession>, attemptHash?: string, git: CliDeps["git"] = gitRunner) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  if (row !== undefined)
    opened.value.insertSession({
      session_id: X,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1_000,
      ...row,
    });
  if (attemptHash !== undefined) opened.value.setSessionSecretHash(X, attemptHash);
  opened.value.close();
  const runner = new UnitRunner();
  const clock = new WaitClock(5_000);
  const lockDir = join(home, ".devd", "locks");

  /** The reply object, or one that says there was none, so a missing verb fails by assertion. */
  function replyOf(out: string): Record<string, unknown> {
    return out.trim() === ""
      ? { result: "no reply" }
      : z.record(z.string(), z.unknown()).parse(JSON.parse(out));
  }

  async function run(verb = "stop-unit", request: unknown = { session_id: X }) {
    let out = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git,
      codeHost: () => {
        throw new Error("no code host");
      },
      readStdin: async () => JSON.stringify(request),
    };
    const code = await main(["worker", verb], deps);
    return { code, reply: replyOf(out) };
  }
  /** Tries the sessions lock at once, as a spawn would. */
  const tryLock = async () => {
    const l = await sessionsLock({ lockDir, clock: new FakeClock(0) }, 0);
    if (l.ok) l.value.release();
    return l.ok;
  };
  return { runner, clock, lockDir, run, tryLock };
}

test("Codex publication rejects a superseded attempt before opening staging", async () => {
  const current = "a".repeat(64);
  const worker = setup({ runtime: "codex" }, current);
  const request = {
    session_id: X,
    attempt_hash: "b".repeat(64),
    commit: "c".repeat(40),
  };
  expect((await worker.run("codex-publish", request)).reply).toEqual({
    result: "failed",
    reason: "Codex publication does not match an active worker attempt",
  });
  expect((await worker.run("codex-publish", { ...request, attempt_hash: current })).reply).toEqual({
    result: "failed",
    reason: "no private Git staging for this session",
  });
});

test("Codex review authenticates the attempt before publishing its checkout", async () => {
  const secret = "a".repeat(64);
  const attempt_hash = hashSessionSecret(secret);
  const worker = setup({ runtime: "codex" }, attempt_hash);
  const request = {
    session_id: X,
    attempt_hash,
    commit: "c".repeat(40),
    review: { kind: "code", json: false },
    secret,
  };
  expect((await worker.run("codex-review", { ...request, secret: "b".repeat(64) })).reply).toEqual({
    result: "failed",
    reason: "invalid Codex gate credential",
  });
  expect((await worker.run("codex-review", request)).reply).toEqual({
    result: "failed",
    reason: "no private Git staging for this session",
  });
});

test("Codex shipping verification lookup checks the assigned revision and attempt", async () => {
  const commit = "c".repeat(40);
  const tree = "d".repeat(40);
  const attempt_hash = "a".repeat(64);
  const worker = setup({ runtime: "codex" }, attempt_hash, () => async ({ cwd, args }) => {
    expect(cwd).toBe("/w");
    expect(args).toEqual(["rev-parse", "HEAD", "HEAD^{tree}"]);
    return ok({ exitCode: 0, stdout: `${commit}\n${tree}\n`, stderr: "" });
  });
  const request = { session_id: X, attempt_hash, commit, tree, base: commit, stage: "static" };
  expect((await worker.run("codex-verification", request)).reply).toEqual({
    result: "verification",
    row: null,
  });
  expect(
    (await worker.run("codex-verification", { ...request, tree: "0".repeat(40) })).reply,
  ).toMatchObject({
    result: "failed",
    reason: "the worker checkout changed since the shipping revision was selected",
  });
  expect(
    (await worker.run("codex-verification", { ...request, attempt_hash: "b".repeat(64) })).reply,
  ).toMatchObject({
    result: "failed",
    reason: "Codex verification lookup does not match an active worker attempt",
  });
});

test("Codex blocker stop checks the exact attempt before stopping the worker unit", async () => {
  const current = "a".repeat(64);
  const worker = setup({ runtime: "codex", handle: "codex-current" }, current);
  const request = { session_id: X, attempt_hash: "b".repeat(64) };
  expect((await worker.run("codex-stop", request)).reply).toEqual({
    result: "failed",
    reason: "Codex stop does not match an active worker attempt",
  });
  expect(worker.runner.log).toEqual([]);
  expect((await worker.run("codex-stop", { ...request, attempt_hash: current })).reply).toEqual({
    result: "stopped",
    session_id: X,
  });
  expect(worker.runner.stops[0]).toMatchObject({
    runtime: "codex",
    handle: "codex-current",
  });
  expect((await worker.run("codex-stop", { ...request, attempt_hash: current })).reply).toEqual({
    result: "not-running",
    session_id: X,
  });
});

test("Codex blocker retry confirms absence after a sweep without stopping a visible unit", async () => {
  const attempt_hash = "a".repeat(64);
  const worker = setup({ runtime: "codex", status: "gone" }, attempt_hash);
  const request = { session_id: X, attempt_hash };
  expect((await worker.run("codex-stop", request)).reply.result).toBe("still-running");
  worker.runner.shown = [];
  expect((await worker.run("codex-stop", request)).reply.result).toBe("not-running");
  expect(worker.runner.stops).toEqual([]);
});

test("Codex cleanup refuses a stale attempt and leaves a visible unit alone", async () => {
  const attempt_hash = "a".repeat(64);
  const worker = setup({ runtime: "codex" }, attempt_hash);
  expect(
    (
      await worker.run("codex-cleanup", {
        session_id: X,
        attempt_hash: "b".repeat(64),
        check: true,
      })
    ).reply,
  ).toEqual({
    result: "failed",
    reason: "Codex cleanup does not match the worker assignment",
  });
  expect(worker.runner.log).toEqual([]);
  expect(
    (await worker.run("codex-cleanup", { session_id: X, attempt_hash, check: false })).reply,
  ).toEqual({
    result: "failed",
    reason: "the assigned unit is still running",
  });
  expect(worker.runner.stops).toEqual([]);
});

describe("devd worker stop-unit", () => {
  test("stops a session that has no row and confirms it is gone", async () => {
    const s = setup();
    const r = await s.run();
    expect(r).toEqual({ code: 0, reply: { result: "stopped", session_id: X } });
    expect(s.runner.stops).toEqual([
      {
        sessionId: X,
        name: expect.any(String),
        runtime: "claude",
        handle: unitName(X),
      },
    ]);
    expect(s.runner.log).toEqual(["list 1", "stop", "list 2"]);
  });

  test("stops a session whose row is gone, where stop answers already-gone", async () => {
    const s = setup({ status: "gone" });
    const stop = await s.run("stop");
    expect(stop.reply.result).toBe("already-gone");
    expect(s.runner.stops).toEqual([]);
    const r = await s.run();
    expect(r.reply).toEqual({ result: "stopped", session_id: X });
    expect(s.runner.stops).toHaveLength(1);
  });

  test("an id the machine does not show is not-running and stops nothing", async () => {
    const s = setup();
    s.runner.shown = [];
    const r = await s.run();
    expect(r).toEqual({
      code: 0,
      reply: { result: "not-running", session_id: X },
    });
    expect(s.runner.stops).toEqual([]);
    expect(s.runner.log).toEqual(["list 1"]);
  });

  test("a unit still shown after the stop is still-running", async () => {
    const s = setup();
    s.runner.stays = true;
    const r = await s.run();
    expect(r.reply).toEqual({ result: "still-running", session_id: X });
    expect(s.runner.stops).toHaveLength(1);
  });

  test("a bad request is refused before any call", async () => {
    const s = setup();
    const r = await s.run("stop-unit", { session_id: "eng:A-1" });
    expect(r.reply.result).toBe("failed");
    expect(s.runner.log).toEqual([]);
  });
});

describe("devd worker stop-unit failures", () => {
  const cases: [string, Partial<UnitRunner>, string[], string][] = [
    ["the first list fails", { failList: 1 }, ["list 1"], "list boom"],
    ["the stop fails", { failStop: true }, ["list 1", "stop"], "stop boom"],
    ["the second list fails", { failList: 2 }, ["list 1", "stop", "list 2"], "list boom"],
  ];
  test.each(cases)(
    "%s: failed with the reason, and the lock is free after",
    async (_w, set, log, why) => {
      const s = setup();
      Object.assign(s.runner, set);
      const r = await s.run();
      expect(r.code).toBe(1);
      expect(r.reply.result).toBe("failed");
      expect(String(r.reply.reason)).toContain(why);
      expect(r.reply.result).not.toBe("stopped");
      expect(s.runner.log).toEqual([...log]);
      expect(await s.tryLock()).toBe(true);
    },
  );
});

describe("devd worker stop-unit lock", () => {
  const lockCases: [string, boolean, string[]][] = [
    ["a unit that is shown", true, ["list 1", "stop", "list 2"]],
    ["a unit that is not shown", false, ["list 1"]],
  ];
  test.each(lockCases)("waits for a held sessions lock (%s)", async (_w, shown, after) => {
    const s = setup();
    if (!shown) s.runner.shown = [];
    const held = await sessionsLock({
      lockDir: s.lockDir,
      clock: new FakeClock(0),
    });
    if (!held.ok) throw new Error(held.error);
    const seen: { held: string[] | null } = { held: null };
    s.clock.onSleep = () => {
      seen.held = [...s.runner.log];
      held.value.release();
    };
    const r = await s.run();
    expect(seen.held).toEqual([]);
    expect(r.code).toBe(0);
    expect(s.runner.log).toEqual(after);
    expect(await s.tryLock()).toBe(true);
  });

  test("the lock is held from the stop through the second list", async () => {
    const s = setup();
    const between: { got: boolean | null } = { got: null };
    s.runner.betweenStopAndList = async () => {
      between.got = await s.tryLock();
    };
    const r = await s.run();
    expect(r.reply.result).toBe("stopped");
    expect(between.got).toBe(false);
  });
});

describe("a worker that stops listing the unit makes the machine idle", () => {
  test("machineIdle turns from busy to idle after stop-unit", async () => {
    const s = setup();
    const live: WorkerClient["live"] = async () => {
      const found = await s.runner.machineSessions();
      if (!found.ok) throw new Error("list");
      return ok({
        result: "ok",
        sessions: found.value.map((m) => ({
          session_id: m.sessionId,
          name: "n",
        })),
        foreign: [],
        load1: 0,
        cores: 4,
      });
    };
    const worker: Pick<WorkerClient, "live" | "status"> = {
      live,
      status: unexpected,
    };
    const store = { runningSessions: () => [], activeSpawnIntents: () => [] };
    const before = await machineIdle({ store, worker }, "w1");
    expect(before.idle).toBe(false);
    expect(before.evidence.worker_sessions).toEqual([X]);
    await s.run();
    const after = await machineIdle({ store, worker }, "w1");
    expect(after.idle).toBe(true);
  });
});

test("stop-unit sweeps what a unit that ended by itself left, so the id is gone", async () => {
  const w = setup();
  w.runner.ended = true;
  const { code, reply } = await w.run();
  expect(code).toBe(0);
  expect(reply).toEqual({ result: "stopped", session_id: X });
  expect(w.runner.log).toEqual(["list 1", "stop", "sweep", "list 2"]);
  expect(w.runner.swept[0]?.handle).toBe(unitName(X));
});

test("stop-unit fails when the sweep of an ended unit fails", async () => {
  const w = setup();
  w.runner.ended = true;
  w.runner.failSweep = true;
  const { reply } = await w.run();
  expect(reply.result).toBe("failed");
});
