/**
 * `devd done` as its own process, with a session runner whose sessions are process
 * groups, as a systemd unit is a cgroup: `stop` kills the session's whole group, and
 * `detach` starts the command in a new group of its own, so a stop does not reach it.
 * argv: <marker> <devd arguments>. The marker is in the command line of every process
 * this fixture starts, so the runner and the test signal a group only while it still
 * holds one of them. Env: DEVD_TEST_GROUPS, a JSON file of session id -> process group
 * id; DEVD_TEST_DETACHED, a file each detached command's group id and argv are appended
 * to. The real clock; every child has a deadline, and the process exits at one too.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { main } from "../../../src/cli/router.ts";
import { systemClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { run } from "../../../src/core/run.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionRef, SessionRunner } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { awaitOwnedGone, killOwnedGroup, ownedMembers } from "../../helpers/proc.ts";

const WORKER = join(import.meta.dir, "done-detach.worker.ts");
const [marker, ...argv] = Bun.argv.slice(2);
if (marker === undefined) {
  console.error("usage: done-detach.worker.ts <marker> <devd arguments>");
  process.exit(2);
}
const groupsFile = process.env.DEVD_TEST_GROUPS ?? "";
const detachedFile = process.env.DEVD_TEST_DETACHED ?? "";
const clock = systemClock;
const logger = new MemoryLogger(clock);

/** The variables that place a call inside a session; a detached command has none. */
const SESSION_VARIABLES = ["DEVD_SESSION_ID", "DEVD_ROLE", "DEVD_CARD", "DEVD_WORKTREE"];

// A bound on the whole process, whatever it waits for.
clock.timer(60_000, () => process.exit(3));

function groupOf(session: SessionRef): number {
  const groups = z
    .record(z.string(), z.number())
    .parse(JSON.parse(readFileSync(groupsFile, "utf8")));
  const pgid = groups[session.sessionId];
  if (pgid === undefined) throw new Error(`no process group for ${session.sessionId}`);
  return pgid;
}

const runner: SessionRunner = {
  start: async () => err({ kind: "start-failed", detail: "this runner never starts a session" }),
  resume: async () => err({ kind: "resume-failed", detail: "this runner never resumes" }),
  usage: async () => ok(null),
  buckets: async () => ok(null),
  idle: async () => ok(null),
  pane: async () => ok(""),
  sendKeys: async () => err({ kind: "keys-failed", detail: "this runner types nothing" }),
  activity: async () => err({ kind: "idle-failed", detail: "this runner reads no pane" }),
  once: async () => err({ kind: "once-failed", detail: "this runner never makes a one-shot call" }),
  async status(session) {
    const members = await ownedMembers(groupOf(session), marker);
    return ok(members.length > 0 ? "running" : "stopped");
  },
  async stop(session) {
    const pgid = groupOf(session);
    if (!(await killOwnedGroup(pgid, marker))) return ok("already-ended");
    const left = await awaitOwnedGone(pgid, marker);
    return left.length === 0
      ? ok("stopped")
      : err({ kind: "stop-failed", detail: `process group ${pgid} is still there` });
  },
  async machineSessions() {
    return ok([]);
  },
  async outsideWork() {
    return ok({ foreign: [], load1: 0.1, cores: 4 });
  },
  async detach(command) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    for (const name of SESSION_VARIABLES) delete env[name];
    // sh starts the command in the background and exits; the command keeps sh's new group.
    const res = await run(
      {
        cmd: "sh",
        args: [
          "-c",
          '"$0" "$@" >/dev/null 2>&1 </dev/null &',
          process.execPath,
          WORKER,
          marker,
          ...command,
        ],
        env,
        purpose: "test: detach a devd command",
        timeoutMs: 30_000,
      },
      {
        clock,
        logger,
        onSpawn: (pid) => appendFileSync(detachedFile, `${JSON.stringify({ pid, command })}\n`),
      },
    );
    return res.ok && res.value.exitCode === 0
      ? ok(undefined)
      : err({ kind: "detach-failed", detail: "sh did not start the command" });
  },
};

const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
const code = await main(argv, {
  clock,
  env: process.env,
  cwd: process.cwd(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  which: (command, path) => Bun.which(command, { PATH: path }),
  tracker: fakeFactory({ one: tracker }).factory,
  reviewer: () => {
    throw new Error("devd done never reviews");
  },
  verifyResults: storedVerifyResults,
  runner: () => runner,
  git: gitRunner,
  codeHost: () => {
    throw new Error("devd done never ships");
  },
  readStdin: async () => "",
});
process.exit(code);
