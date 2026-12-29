/**
 * The `devd` of a live test's sessions: the real CLI with three test changes.
 *   1. The tracker is the JSON board in `$HOME/board.json` (see board-tracker.ts).
 *   2. The Stop hook waits 30 times faster for a message, so a session reaches `idle` in
 *      about 18 s instead of 9 min. Only the clock of that one hook is scaled, and the times
 *      it wrote are put back to real time when it ends.
 *   3. An Engineer's session is never launched or watched: the test's Engineers are scripted
 *      rows (`eng-<card>`), and a resume of one succeeds.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { main } from "../../src/cli/router.ts";
import type { Clock } from "../../src/core/clock.ts";
import { ok } from "../../src/core/result.ts";
import { codexReviewer } from "../../src/gates/review/codex.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import { claudeRunner } from "../../src/sessions/claude/runner.ts";
import { hostSlotPorts } from "../../src/sessions/claude/slot-ports.ts";
import type { SessionRunnerFactory, SessionStatus } from "../../src/sessions/runner.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { githubHost } from "../../src/vcs/github.ts";
import { boardTracker } from "./board-tracker.ts";
import { realDeps } from "./env.ts";

const REAL: Clock = realDeps({}).clock;
const SPEED = 30;

/** Real time, except that a sleep takes 1/SPEED of its time and moves `now` the whole of it. */
function fastClock(): Clock {
  let skew = 0;
  return {
    now: () => REAL.now() + skew,
    sleep: async (ms) => {
      await REAL.sleep(ms / SPEED);
      skew += ms - ms / SPEED;
    },
    timer: REAL.timer,
  };
}

const runner: SessionRunnerFactory = (deps) => {
  const real = claudeRunner(deps);
  return {
    ...real,
    resume: async (session, spec) =>
      spec.target.role === "engineer" ? ok(undefined) : real.resume(session, spec),
    stop: (session) => real.stop(session),
    status: async (session, opts) =>
      session.sessionId.startsWith("eng-")
        ? ok<SessionStatus>("running")
        : real.status(session, opts),
    usage: (s) => real.usage(s),
    buckets: (s) => real.buckets(s),
    idle: (s) => real.idle(s),
    pane: (...args) => real.pane(...args),
    sendKeys: (...args) => real.sendKeys(...args),
    activity: (s) => real.activity(s),
    machineSessions: () => real.machineSessions(),
    outsideWork: (ids) => real.outsideWork(ids),
    detach: (argv) => real.detach(argv),
    once: (req) => real.once(req),
  };
};

const argv = Bun.argv.slice(2);
// hygiene-allow machine-env: the case's HOME is the board's directory.
const home = process.env.HOME ?? "";
const board = join(home, "board.json");
const code = await main(argv, {
  clock: argv[0] === "hook" && argv[1] === "Stop" ? fastClock() : REAL,
  env: process.env,
  cwd: process.cwd(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  which: (command, path) => Bun.which(command, { PATH: path }),
  tracker: () => boardTracker(board),
  reviewer: codexReviewer,
  verifyResults: storedVerifyResults,
  runner,
  codeHost: githubHost,
  git: gitRunner,
  readStdin: () => Bun.stdin.text(),
  slotPorts: (logger) => {
    const ports = hostSlotPorts({ clock: REAL, logger, env: process.env });
    return {
      ...ports,
      // A scripted Engineer has no tmux server; its slot is held by a process that lives.
      serverPid: async (id) => (id.startsWith("eng-") ? process.ppid : ports.serverPid(id)),
    };
  },
});

/**
 * The fast clock of the Stop hook runs ahead of real time, and the rows the hook wrote carry
 * that time. Put each one that is in the future back to now, so the log reads in real time.
 */
function unskew(): void {
  const db = new Database(join(home, ".devd", "devd.db"));
  try {
    const now = REAL.now();
    db.query("UPDATE events SET at = ? WHERE at > ?").run(now, now);
    db.query("UPDATE sessions SET idle_since = ? WHERE idle_since > ?").run(now, now);
  } finally {
    db.close();
  }
}
if (argv[0] === "hook" && argv[1] === "Stop") unskew();
process.exitCode = code;
