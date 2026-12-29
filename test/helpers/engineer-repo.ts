import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { detachedRecoveryEnv } from "../../src/cli/message-delivery.ts";
import { main } from "../../src/cli/router.ts";
import { type Cancel, type Clock, FakeClock, systemClock } from "../../src/core/clock.ts";
import { CardId } from "../../src/core/ids.ts";
import { ok } from "../../src/core/result.ts";
import type { Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import type { MachineProbe } from "../../src/sessions/machine.ts";
import { hashSessionSecret } from "../../src/sessions/secret.ts";
import { type GitRunnerFactory, gitRunner } from "../../src/vcs/git.ts";
import { FakeCodeHost } from "./fake-code-host.ts";
import { FakeReviewer } from "./fake-reviewer.ts";
import { FakeSessionRunner, inProcessDevd } from "./fake-runner.ts";
import { FakeSlotPorts } from "./fake-slot-ports.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { writeClaudePlugins } from "./plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "./preflight.ts";
import { ShipRepo, storeReview, storeVerify, withStore } from "./ship-repo.ts";
import { specPass } from "./spec-pass.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
  { id: "s-released", name: "Released" },
  { id: "s-shipped", name: "Shipped" },
  { id: "s-building", name: "Building" },
];

const CONFIG = {
  claude_model: "claude-opus-5-5",
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "", connection: "one" } },
  // These tests age Engineers by hours on a fake clock to test other rules.
  watchdog: { minutes: 0, idle_minutes: 0 },
};

/** The session ids the fake runner gives the first and second session it starts. */
export const ID1 = "00000000-0000-4000-8000-000000000001";
export const ID2 = "00000000-0000-4000-8000-000000000002";

export function queuedMessageId(output: string): number {
  const match = /^queued (\d+)\n$/.exec(output);
  if (match?.[1] === undefined) throw new Error(`expected queued message id, got: ${output}`);
  return Number(match[1]);
}

/** One git call devd made: where it ran and what it ran. */
type GitCall = { readonly cwd: string; readonly args: readonly string[] };

const PASS_REPLY = { message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null };

/**
 * A repo with a remote, cards A-1 and A-2 in Todo, and devd wired to fakes: the session
 * runner, the tracker, the code host and the reviewer. Git is real, through a runner that
 * records the working directory of each call. The main checkout is on `main`, so
 * `devd spawn engineer` makes each card's worktree in it.
 */
/**
 * A fake clock whose timers are real: tests set the time devd reads, while every child
 * process run() starts keeps a real deadline and is killed and reaped when it passes.
 */
class ChildBoundClock extends FakeClock {
  override timer(ms: number, fn: () => void): Cancel {
    return systemClock.timer(ms, fn);
  }
}

export async function engineerRepo(
  files: Readonly<Record<string, string>> = {},
  /** Where the repo lives; the default is a temp dir removed after the test. */
  root?: string,
) {
  // A fresh repo in the test's own temp dir, removed after the test.
  const repo = await ShipRepo.create(files, root);
  await repo.git(["checkout", "-q", "main"]);
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(
    join(repo.home, ".devd", "config.json"),
    JSON.stringify({ ...CONFIG, projects: { p1: { repo: repo.dir, connection: "one" } } }),
  );
  writeRepoConfig(repo.dir);
  writeClaudePlugins(repo.home);
  const tracker = new FakeTracker(STATES);
  tracker.put(
    "A-1",
    "Todo",
    "Greet the user",
    "The app greets the user by name.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
  );
  tracker.put(
    "A-2",
    "Todo",
    "Wave at the user",
    "The app waves.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It waves.",
  );
  const { factory, built } = fakeFactory({ one: tracker });
  const clock = new ChildBoundClock(1_000_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok(PASS_REPLY));
  /** What `devd spawn` asks the host; a test replaces a field to change the machine. */
  const machine: {
    probe: MachineProbe;
    which: CliDeps["which"];
    exec: CliDeps["exec"];
    version: string;
    transport?: CliDeps["transport"];
  } = { probe: fakeProbe(), which: whichAll, exec: undefined, version: TEST_VERSION };
  const gitCalls: GitCall[] = [];
  const git: GitRunnerFactory = (deps) => {
    // Admission tests may use virtual timers; actual git children still need real deadlines.
    const real = gitRunner({
      ...deps,
      clock: {
        now: () => deps.clock.now(),
        sleep: (ms) => deps.clock.sleep(ms),
        timer: systemClock.timer,
      },
    });
    return (req) => {
      gitCalls.push({ cwd: req.cwd, args: req.args });
      return real(req);
    };
  };
  const dbPath = join(repo.home, ".devd", "devd.db");
  /** The box slot ledger every call uses; a test lowers the cap in `env`. */
  const box = { dir: join(repo.home, ".devd", "box"), ports: new FakeSlotPorts() };
  const env = {
    ...repo.env(),
    DEVD_TEST_KEY_ONE: "sentinel-value-one",
    DEVD_BOX_DIR: box.dir,
    DEVD_BOX_MAX_CHILDREN: "9",
  };
  const base = {
    clock,
    which: whichAll,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    codeHost: host.factory(),
    git,
  };
  const runner: FakeSessionRunner = new FakeSessionRunner(
    inProcessDevd({
      ...base,
      cwd: repo.dir,
      // A spawn a session makes (the TL's) preflights the machine as `cli` does.
      probe: machine.probe,
      version: machine.version,
      exec: machine.exec,
      get transport() {
        return machine.transport;
      },
      // A devd call a session or a detached command makes controls sessions through the
      // same runner, as it would on the machine.
      runner: () => runner,
    }),
  );

  /**
   * Runs devd in `cwd` (default: the main checkout), with `extraEnv` added to the
   * environment: DEVD_SESSION_ID makes it a call from inside that session.
   */
  async function cli(
    argv: readonly string[],
    cwd = repo.dir,
    extraEnv: Readonly<Record<string, string | undefined>> = {},
    stdin = "",
    clockOverride: Clock = clock,
  ) {
    const captured = depsOf(cwd, extraEnv, stdin, clockOverride);
    const code = await main(argv, captured.deps);
    return { code, out: captured.out(), err: captured.err() };
  }

  /** Simulates the successful launcher handoff, then lets the test run the child route explicitly. */
  async function detachedTell(
    argv: readonly string[],
    cwd = repo.dir,
    extraEnv: Readonly<Record<string, string | undefined>> = {},
    stdin = "",
    clockOverride: Clock = clock,
  ) {
    const captured = depsOf(cwd, extraEnv, stdin, clockOverride);
    const launched: number[] = [];
    const code = await main(argv, {
      ...captured.deps,
      detachRecovery: (id) => launched.push(id),
    });
    return { code, out: captured.out(), err: captured.err(), launched };
  }

  /** The exact safe environment a detached tell child receives for this queued Engineer message. */
  function recoveryEnvFor(
    id: number,
    cwd = repo.dir,
    clockOverride: Clock = clock,
    extraEnv: Readonly<Record<string, string | undefined>> = {},
  ) {
    const message = db((store) => store.getMessage(id));
    if (message === null) throw new Error(`expected queued message ${id}`);
    const captured = depsOf(cwd, extraEnv, "", clockOverride);
    return detachedRecoveryEnv(id, message.to_addr, captured.deps.env, clockOverride);
  }

  /** Runs the exact internal CLI route started by a detached tell child, without caller identity. */
  async function recoverTell(id: number, cwd = repo.dir, clockOverride: Clock = clock) {
    const captured = depsOf(
      cwd,
      { DEVD_SESSION_ID: undefined, DEVD_SESSION_SECRET: undefined },
      "",
      clockOverride,
    );
    const code = await main(["tell-recover", String(id)], {
      ...captured.deps,
      env: recoveryEnvFor(id, cwd, clockOverride),
    });
    return { code, out: captured.out(), err: captured.err() };
  }

  /** The CLI deps `cli` runs with, and what they printed so far; for a test that runs one command function. */
  function depsOf(
    cwd = repo.dir,
    extraEnv: Readonly<Record<string, string | undefined>> = {},
    stdin = "",
    clockOverride: Clock = clock,
  ) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      ...base,
      clock: clockOverride,
      cwd,
      which: (c, p) => machine.which(c, p),
      probe: machine.probe,
      version: machine.version,
      exec: machine.exec,
      transport: machine.transport,
      env: { ...env, ...extraEnv },
      // A full verify here runs in this process, not in a unit of its own.
      platform: "darwin",
      slotPorts: () => box.ports,
      runner: runner.factory(),
      // A poll here must not start a real sweep process; its claim stands as for a live one.
      worktreeSweep: { start: () => ({ pid: process.pid }) },
      readStdin: async () => stdin,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
    };
    return { deps, out: () => out, err: () => errText };
  }

  const worktree = (card: string) => join(repo.dir, ".devd", "worktrees", card);
  const db = <T>(fn: (store: Store) => T): T => withStore(dbPath, fn, clock);

  function approveSpec(card = "A-1") {
    const text = tracker.descriptions.get(card);
    if (text === undefined) throw new Error(`missing fixture card ${card}`);
    db((s) => specPass(s, card, text, tracker.cards.get(card)?.title));
  }
  // The two default work cards are approved inputs; tests editing them approve explicitly.
  approveSpec("A-1");
  approveSpec("A-2");

  /** Spawns an explicitly approved fixture card, then plays its session start. Admission refusals use cli directly. */
  async function spawn(card: string) {
    approveSpec(card);
    const res = await cli(["spawn", "engineer", "--card", card]);
    if (res.code !== 0) throw new Error(`spawn ${card} failed: ${res.err}`);
    await runner.drain();
    // A test calls as the session with the shared `test-secret`, not the random one of the spawn.
    const raw = new Database(dbPath, { strict: true });
    raw.run("UPDATE sessions SET secret_hash = ? WHERE card_id = ?", [
      hashSessionSecret("test-secret"),
      card,
    ]);
    raw.close();
    for (const row of db((s) => s.listSessions()))
      if (row.card_id === card) runner.setSecret(row.session_id, "test-secret");
    repo.config({}, worktree(card));
    return res;
  }

  /** Commits a change in the card's worktree. */
  async function commit(card: string, path: string, text: string, message: string) {
    await repo.commit({ [path]: text }, message, worktree(card));
  }

  /** Stores a PASS verify for the worktree's HEAD, which a review needs. */
  async function verify(card: string) {
    const key = await repo.key(worktree(card));
    db((s) => storeVerify(s, card, key, true));
  }

  /**
   * Stores a PASS verify and review for the worktree's HEAD and ships until merged. The
   * merge records a landing, so a PASS post-merge verdict for it is stored too, unless
   * `pmv` is false.
   */
  async function shipMerged(card: string, opts: { pmv?: boolean } = {}) {
    const key = await repo.key(worktree(card));
    db((s) => {
      storeVerify(s, card, key, true);
      storeReview(s, card, key, "PASS");
    });
    for (let i = 0; i < 5; i++) {
      const res = await cli(["ship", card, "--project", "p1"], worktree(card));
      if (res.out.trim() === "merged") {
        if (opts.pmv !== false) storePmvPass(card);
        return;
      }
      if (res.code !== 0) throw new Error(`ship ${card} refused: ${res.out}${res.err}`);
    }
    throw new Error(`ship ${card} did not merge`);
  }

  /** Stores a PASS post-merge verdict for the card's landed commit, if it has one. */
  function storePmvPass(card: string) {
    db((s) => {
      const commit = s.landingCommit(CardId.parse(card));
      if (commit === null) return;
      s.recordPmvVerdict(
        { card_id: CardId.parse(card), commit_sha: commit, verdict: "PASS", criteria: "[]" },
        { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      );
    });
  }

  /** True when the local branch exists in the main checkout. */
  async function hasBranch(name: string): Promise<boolean> {
    const refs = await repo.git(["for-each-ref", "--format=%(refname)", `refs/heads/${name}`]);
    return refs !== "";
  }

  return {
    machine,
    repo,
    tracker,
    /** The connections the tracker factory has been asked to build. */
    built,
    clock,
    host,
    reviewer,
    runner,
    gitCalls,
    dbPath,
    env,
    box,
    cli,
    depsOf,
    detachedTell,
    recoveryEnvFor,
    recoverTell,
    worktree,
    db,
    spawn,
    approveSpec,
    commit,
    verify,
    shipMerged,
    storePmvPass,
    hasBranch,
  };
}
