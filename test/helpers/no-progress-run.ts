import { expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { openSessionDeps } from "../../src/cli/sessions.ts";
import { tickPass } from "../../src/cli/tick.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { loadConfig } from "../../src/core/config.ts";
import { CardId } from "../../src/core/ids.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import type { Result } from "../../src/core/result.ts";
import { err, ok } from "../../src/core/result.ts";
import type { Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import { runnerForPlatform } from "../../src/sessions/macos/runner.ts";
import type { SessionError, SessionRef, SessionSpec } from "../../src/sessions/runner.ts";
import { isParked } from "../../src/tick/park.ts";
import type { TrackerState } from "../../src/trackers/tracker.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { exec } from "./cli.ts";
import { childEnv, withPath } from "./env.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { writeClaudePlugins } from "./plugin.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "./preflight.ts";
import { specPass } from "./spec-pass.ts";
import { tempDir } from "./tmp.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const none = { exitCode: 0, stdout: "", stderr: "" };
const CHILD_MS = 3_000;

/**
 * A temporary HOME with the real tick pass. The store, the config, the git runner and the pane
 * read come from `openSessionDeps` and the production runner, as `devd tick` builds them. An
 * Engineer is a real tmux session in a real git repo whose shell runs the lines it is sent.
 * The project has a tracker connection `c` that serves `fake`; a spawned Engineer's card is put in it.
 */
export async function openTickWorld(
  opts: { watchdog?: Record<string, unknown>; slots?: number } = {},
) {
  const dir = tempDir("devd-no-progress-pass-");
  const clock = new FakeClock(NOW);
  const repo = join(dir, "wt");
  mkdirSync(repo);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The user service manager of this host may not answer. The stand-in reports a unit as
  // active while its tmux session exists, and ends the session on a stop.
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/sh
id=$(echo "$3" | sed 's/^devd-session-//')
if [ "$2" = "stop" ]; then tmux -L "devd-$id" kill-server; exit 0; fi
if tmux -L "devd-$id" has-session -t "devd-$id" 2>/dev/null; then echo active; exit 0; fi
echo inactive
exit 3
`,
  );
  chmodSync(join(bin, "systemctl"), 0o755);
  const env = childEnv(dir, { PATH: withPath(bin), K: "k" });
  const git = gitRunner({ clock, logger: new MemoryLogger(clock), env });
  const sh = async (...args: string[]) => {
    const res = await git({
      cwd: repo,
      args,
      // hygiene-allow real-deadline: a real git child; the limit only stops a hang.
      timeoutMs: CHILD_MS,
    });
    expect(res.ok && res.value.exitCode === 0).toBe(true);
  };
  const head = async (cwd = repo) => {
    const res = await git({
      cwd,
      args: ["rev-parse", "HEAD"],
      // hygiene-allow real-deadline: a real git child; the limit only stops a hang.
      timeoutMs: CHILD_MS,
    });
    expect(res.ok && res.value.exitCode === 0).toBe(true);
    return res.ok ? res.value.stdout.trim() : "";
  };
  const tmuxOf =
    (id: string) =>
    (...args: string[]) =>
      exec({
        cmd: "tmux",
        args: ["-L", `devd-${id}`, ...args],
        purpose: "test: tmux",
        // hygiene-allow real-deadline: a real tmux child; the limit only stops a hang.
        timeoutMs: CHILD_MS,
        env,
      });
  await sh("init", "-q", "-b", "main");
  writeFileSync(join(repo, "f.txt"), "base\n");
  await sh("add", "f.txt");
  await sh("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  COMMIT = await head();
  // The repo has an `origin` and a repo config, as the project `devd spawn engineer` reads.
  const origin = join(dir, "origin.git");
  mkdirSync(origin);
  const gitHere = async (cwd: string, ...args: string[]) => {
    const res = await git({
      cwd,
      args,
      // hygiene-allow real-deadline: a real git child; the limit only stops a hang.
      timeoutMs: CHILD_MS,
    });
    expect(res.ok && res.value.exitCode === 0).toBe(true);
  };
  await gitHere(origin, "init", "-q", "--bare", "-b", "main");
  await sh("remote", "add", "origin", origin);
  await sh("push", "-q", "origin", "main");
  writeRepoConfig(repo);
  const home = join(dir, ".devd");
  mkdirSync(home, { recursive: true });
  writeClaudePlugins(dir);
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "k\n");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      projects: { p: { repo, connection: "c" } },
      machines: { hq: { slots: opts.slots ?? 4 } },
      claude_model: "m",
      watchdog: opts.watchdog ?? {},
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
      linear: { key_file: keyFile },
    }),
  );
  const fake = new FakeTracker(STATES);
  const loaded = loadConfig(join(home, "config.json"));
  if (!loaded.ok) throw new Error("config");
  const ids: string[] = [];
  /**
   * Starts the shell stub in a tmux pane in place of the model CLI. Both a spawn and the
   * resume of a woken session start it, so no test run launches a real model CLI.
   */
  const shellStartOf = async (
    spec: SessionSpec,
    name: string,
    seen: (id: string) => void = () => {},
  ): Promise<Result<SessionRef, SessionError>> => {
    const id = spec.sessionId ?? randomUUID();
    const refused = spec.beforeLaunch?.(id) ?? null;
    if (refused !== null) return err({ kind: "start-failed", detail: refused });
    const made = await tmuxOf(id)(
      "new-session",
      "-d",
      "-s",
      `devd-${id}`,
      "-x",
      "120",
      "-y",
      "30",
      "-c",
      spec.cwd,
      "--",
      "sh",
      "-c",
      'while read -r l; do eval "$l"; done',
    );
    if (made.exitCode !== 0) return err({ kind: "start-failed", detail: made.stderr });
    if (!ids.includes(id)) ids.push(id);
    seen(id);
    return ok({ sessionId: id, name, runtime: "claude", handle: `devd-session-${id}` });
  };
  const deps: CliDeps = {
    clock,
    env,
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({ c: fake }).factory,
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: (d) => {
      const real = runnerForPlatform(process.platform)(d);
      // A woken session is restarted by the tick: its resume starts the shell stub too.
      return new Proxy(real, {
        get: (target, key) => {
          if (key === "resume")
            return async (session: SessionRef, spec: SessionSpec) => {
              const started = await shellStartOf(
                { ...spec, sessionId: session.sessionId },
                session.name,
              );
              return started.ok ? ok(undefined) : started;
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ ...none, stdout: JSON.stringify({ rows: [] }) }),
        tell: async () => none,
        raiseCap: async () => none,
        spawn: async () => none,
        worker: {
          live: async () => ({
            ok: true,
            value: { result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 },
          }),
          stopUnit: async () => ({ ok: true, value: { result: "stopped", session_id: "s" } }),
        },
      },
    },
  };
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) throw new Error(opened.error);
  const life = opened.value;
  // The store is the one in the temporary HOME.
  expect(existsSync(join(dir, ".devd", "devd.db"))).toBe(true);
  return {
    clock,
    life,
    head,
    fake,
    /**
     * An Engineer row with a tmux shell in the repo, made with no `devd spawn`. Only the
     * no-progress replays use it.
     */
    async insertEngineer(card: string) {
      const id = randomUUID();
      const tmux = tmuxOf(id);
      const started = await tmux(
        "new-session",
        "-d",
        "-s",
        `devd-${id}`,
        "-x",
        "120",
        "-y",
        "30",
        "-c",
        repo,
        "--",
        "sh",
        "-c",
        'while read -r l; do eval "$l"; done',
      );
      expect(started.exitCode, started.stderr).toBe(0);
      ids.push(id);
      life.store.insertSession({
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p",
        machine: "hq",
        runtime: "claude",
        handle: `devd-session-${id}`,
        cwd: repo,
        status: "running",
        started_at: clock.now(),
      });
      return { id, tmux };
    },
    /**
     * A real `devd spawn engineer` for the card: its admission, worktree and session row. The
     * runner is the production one except `start`, which opens the shell stub in a tmux pane in
     * place of the model CLI. Returns the session id and the pane's tmux call.
     */
    async spawnEngineer(card: string, flags: string[] = []) {
      fake.put(card, "Todo", `card ${card}`, CARD_TEXT);
      let started: string | null = null;
      const shellStart = (spec: SessionSpec) =>
        shellStartOf(spec, `eng:${card}`, (id) => (started = id));
      const production = deps.runner;
      // The card's text has a passed spec review, as a card of the ready list has.
      specPass(life.store, card, CARD_TEXT);
      let errText = "";
      const spawnDeps: CliDeps = {
        ...deps,
        err: (t) => {
          errText += t;
        },
        which: whichAll,
        probe: fakeProbe(),
        version: TEST_VERSION,
        preflightFailures: async () => [],
        runner: (d) => {
          const real = production(d);
          return new Proxy(real, {
            get: (target, key) => {
              if (key === "start") return shellStart;
              const value = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      };
      const code = await main(
        ["spawn", "engineer", "--card", card, "--project", "p", ...flags],
        spawnDeps,
      );
      expect(code, `spawn ${card}: ${errText}`).toBe(0);
      expect(started).not.toBeNull();
      const id = String(started);
      return { id, tmux: tmuxOf(id) };
    },
    /** `devd stop <name>` through the real CLI. */
    async stop(name: string) {
      expect(await main(["stop", name], deps), `stop ${name}`).toBe(0);
    },
    /** One real tick pass at the clock's time. */
    pass: () => tickPass(deps, loaded.value, life, main),
    async close() {
      life.store.close();
      for (const id of ids) await tmuxOf(id)("kill-server");
    },
  };
}

/**
 * One run of the no-progress rule through the real tick pass. With `working`, every 10 minutes
 * of the fake clock the session edits a file, commits and prints a line, with no devd call. The
 * tick runs every 5 minutes for 60 minutes. The idle-limit rule is off: this run is the
 * 30-minute rule.
 *
 * The longest chain of real waits: 13 passes of 5 s (a git read and a pane read run at once),
 * 2 setup git calls and the tmux start (3 x 3 s), and 6 work lines of a wait and two head reads, 3 s each (18 x 3 s): 65 s of passes, 9 s of setup and 54 s of work, 128 s.
 */
export async function runNoProgress(working: boolean) {
  const world = await openTickWorld({ watchdog: { idle_minutes: 0 } });
  const { clock, life, head } = world;
  const { id, tmux } = await world.insertEngineer("A-9");
  let stoppedAt: number | null = null;
  try {
    for (let m = 0; m <= 60; m += 5) {
      if (working && m > 0 && m % 10 === 0) {
        const before = await head();
        const line = `echo edit ${m} > f.txt && git -c user.name=t -c user.email=t@t commit -qam c${m} && echo committed ${m}; tmux -L devd-${id} wait-for -S w${m}`;
        await tmux("send-keys", "-t", `devd-${id}`, line, "Enter");
        const waited = await tmux("wait-for", `w${m}`);
        expect(waited.exitCode, waited.stderr).toBe(0);
        // Each work interval must have made a new commit on the branch.
        expect(await head()).not.toBe(before);
      }
      await world.pass();
      const row = life.store.getSession(id);
      if (stoppedAt === null && row?.status === "gone") stoppedAt = m;
      clock.advance(5 * MIN);
    }
    return { stoppedAt, parked: isParked(life.store, "A-9", "p") };
  } finally {
    await world.close();
  }
}

const STATES: TrackerState[] = [
  { id: "s-todo", name: "Todo" },
  { id: "s-prog", name: "In Progress" },
  { id: "s-done", name: "Done", type: "completed" },
];
/** The commit a landed card lands at: the HEAD of the newest world's repo, which a verifier checks out. */
let COMMIT = "a".repeat(40);

export const stops = (store: Store, session: string) =>
  store
    .eventsOfKind("session.stop-reason")
    .filter((e) => e.data.session === session)
    .map((e) => e.data.reason);

/** The card landed and its closeout was posted, as `devd ship` and the closeout comment record them. */
export function land(store: Store, card: string, closeout = true) {
  store.recordLandingEvent(CardId.parse(card), "c", COMMIT, null);
  if (!closeout) return;
  expect(store.claimCloseout(card, "c", "What: x. Why: y. How: z. Next: none.")).toBe("claimed");
  store.markCloseoutPosted(card, "c");
}

/** A card text that `devd spawn engineer` accepts: one numbered, labelled criterion. */
const CARD_TEXT =
  "## Goal\n\nx\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: It works.\n   run: true\n   pass: ok\n";
