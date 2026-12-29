/**
 * The detached `devd done-handoff` carries the session secret through a 0600 file, never
 * through the unit env, a command line or a log line, and proves it is the session it ends.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { depsFor, HqWorld, workerCall } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const SECRET = "a1".repeat(32);
const OTHER_SECRET = "b2".repeat(32);
const HANDOFF = "00000000-0000-4000-8000-0000000000aa";
const VARIABLE = "DEVD_SESSION_SECRET";

const exited = (stderr = "", exitCode = 0): Result<RunOutput, never> =>
  ok({
    pid: 1,
    exitCode,
    signal: null,
    timedOut: false,
    stdout: "",
    stderr,
    truncated: false,
    durationMs: 1,
  });

/** A claude runner whose systemd-run is recorded, not run. */
function detachRig(env: Record<string, string>) {
  const dir = tempDir();
  const lockDir = join(dir, "locks");
  const calls: RunRequest[] = [];
  const clock = new FakeClock(1);
  const runner = createClaudeRunner({
    clock,
    logger: new MemoryLogger(clock),
    env: { HOME: dir, PATH: "/usr/bin", ...env },
    model: "m",
    lockDir,
    exec: async (req) => {
      calls.push(req);
      return exited();
    },
  });
  return { runner, calls, lockDir };
}

describe("the detached launch carries the secret outside the unit env", () => {
  test("the secret is in a 0600 file and not in the command line or the unit env", async () => {
    const rig = detachRig({ DEVD_SESSION_ID: SID, [VARIABLE]: SECRET });
    const res = await rig.runner.detach(["done-handoff", HANDOFF]);
    expect(res.ok).toBe(true);
    const call = rig.calls.find((c) => c.cmd === "systemd-run");
    const args = call?.args ?? [];
    // Not in the command line, the unit env (names only on the line, values in req.env), or a log.
    expect(args.join("\n")).not.toContain(SECRET);
    expect(JSON.stringify(call?.env ?? {})).not.toContain(SECRET);
    expect(args).not.toContain(`${VARIABLE}`);
    expect(args).toContain("devd-secret");
    const file = args[args.indexOf("devd-secret") + 1] ?? "";
    expect(readFileSync(file, "utf8")).toBe(SECRET);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a secret file that cannot be written makes the detach fail with no secret in the error", async () => {
    const rig = detachRig({ DEVD_SESSION_ID: SID, [VARIABLE]: SECRET });
    mkdirSync(join(rig.lockDir, ".."), { recursive: true });
    writeFileSync(rig.lockDir, "a file, not a directory");
    const res = await rig.runner.detach(["done-handoff", HANDOFF]);
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain(SECRET);
    expect(rig.calls.filter((c) => c.cmd === "systemd-run")).toEqual([]);
  });

  test("a caller with no secret gets the launch it had before", async () => {
    const rig = detachRig({ DEVD_SESSION_ID: SID });
    await rig.runner.detach(["done-handoff", HANDOFF]);
    const args = rig.calls.find((c) => c.cmd === "systemd-run")?.args ?? [];
    expect(args).not.toContain("devd-secret");
  });
});

const unexpected = async (): Promise<never> => {
  throw new Error("not used");
};

describe("the worker's call to HQ forwards the handoff's secret", () => {
  test("the secret reaches HQ on stdin, never in the remote command line", async () => {
    const world = new HqWorld(new FakeClock(1));
    const call = workerCall(world, { DEVD_HANDOFF_SESSION_ID: SID, [VARIABLE]: SECRET });
    await call(["inbox"], { timeoutMs: 1 });
    const sent = world.calls[0];
    expect(sent?.argv.join("\n")).not.toContain(SECRET);
    expect(sent?.opts.stdin).toBe(`${SECRET}\n`);
    expect(sent?.argv).toContain(`DEVD_SESSION_ID=${SID}`);
  });

  test("a call with no secret sends nothing on stdin", async () => {
    const world = new HqWorld(new FakeClock(1));
    const call = workerCall(world, { DEVD_HANDOFF_SESSION_ID: SID });
    await call(["sessions"], { timeoutMs: 1 });
    expect(world.calls[0]?.opts.stdin).toBeUndefined();
  });
});

/** A runner that reports a running session and records the stops it is asked for. */
class StopRunner implements SessionRunner {
  readonly stops: string[] = [];
  start = unexpected;
  resume = unexpected;
  usage: SessionRunner["usage"] = async () => ok(null);
  buckets: SessionRunner["buckets"] = async () => ok(null);
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  once = unexpected;
  detach = unexpected;
  status: SessionRunner["status"] = async () => ok("running");
  stop: SessionRunner["stop"] = async (ref) => {
    this.stops.push(ref.sessionId);
    return ok("stopped");
  };
}

function handoffRig(hashed = true) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(5_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const sessions: [string, string, string][] = [
    [SID, "eng:A-1", SECRET],
    [OTHER, "eng:A-2", OTHER_SECRET],
  ];
  for (const [id, name, secret] of sessions) {
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: id === SID ? "A-1" : "A-2",
      project: "p1",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: home,
      status: "running",
      started_at: 1,
    });
    if (hashed) store.setSessionSecretHash(id, hashSessionSecret(secret));
  }
  store.appendEvent("card.blocked", { card: "A-1", session: SID });
  const event = store.eventsOfKind("card.blocked")[0];
  store.createHandoff({
    handoff_id: HANDOFF,
    card_id: "A-1",
    session_id: SID,
    attempt: store.sessionAttempt(SID),
    form: "blocked",
    event_id: event?.id ?? 0,
  });
  const out: string[] = [];
  const errs: string[] = [];
  const runner = new StopRunner();
  const run = async (env: Record<string, string>) => {
    const deps = depsFor(
      { home, clock: new FakeClock(5_000), env },
      (t) => void out.push(t),
      (t) => void errs.push(t),
    );
    return main(["done-handoff", HANDOFF], { ...deps, runner: () => runner });
  };
  const eventCount = () =>
    store.eventsOfKind("done.handoff-failed", "done.handoff-completed").length;
  return { store, run, out: () => out.join(""), err: () => errs.join(""), runner, eventCount };
}

describe("devd done-handoff proves it is the session it ends", () => {
  test.each([
    ["no secret", {}],
    ["a wrong secret", { [VARIABLE]: "c3".repeat(32) }],
    ["another session's valid secret", { [VARIABLE]: OTHER_SECRET }],
  ])("%s is refused with a nonzero exit, no stop and no write", async (_name, env) => {
    const r = handoffRig();
    const code = await r.run(env);
    expect(code).not.toBe(0);
    expect(r.err()).toContain("does not match session");
    expect(r.err() + r.out()).not.toContain(SECRET);
    expect(r.err() + r.out()).not.toContain(OTHER_SECRET);
    expect(r.runner.stops).toEqual([]);
    expect(r.eventCount()).toBe(0);
    expect(r.store.getHandoff(HANDOFF)?.used_at).toBeNull();
  });

  test("a session with no stored secret hash is refused, whatever secret the call sends", async () => {
    const r = handoffRig(false);
    const code = await r.run({ [VARIABLE]: SECRET });
    expect(code).not.toBe(0);
    expect(r.runner.stops).toEqual([]);
    expect(r.eventCount()).toBe(0);
    expect(r.store.getHandoff(HANDOFF)?.used_at).toBeNull();
  });

  test("an unauthenticated call for a superseded handoff records no failure", async () => {
    const r = handoffRig();
    r.store.appendEvent("card.blocked", { card: "A-1", session: SID });
    const code = await r.run({ [VARIABLE]: "c3".repeat(32) });
    expect(code).not.toBe(0);
    expect(r.eventCount()).toBe(0);
    expect(r.store.getHandoff(HANDOFF)?.used_at).toBeNull();
  });

  test("the session's own secret is accepted: the handoff is used and the session stopped", async () => {
    const r = handoffRig();
    const code = await r.run({ [VARIABLE]: SECRET });
    expect(r.err()).not.toContain("does not match");
    expect(code).toBe(0);
    expect(r.runner.stops).toEqual([SID]);
    expect(r.store.getHandoff(HANDOFF)?.used_at).not.toBeNull();
    expect(r.err() + r.out()).not.toContain(SECRET);
  });
});
