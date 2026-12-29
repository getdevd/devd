/**
 * `devd tell --pane` against a real tmux session: the real local runner reads the pane with
 * its styles, types text full of shell and Unicode characters, and presses Enter, and a bash
 * script in the pane reads the line back with readline.
 */
import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { tellCommandWith } from "../../src/cli/messages.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { ok } from "../../src/core/result.ts";
import type { RunDeps, RunRequest } from "../../src/core/run.ts";
import { Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../src/sessions/claude/runner.ts";
import type { SessionRunner } from "../../src/sessions/runner.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { exec, execHeld } from "./cli.ts";
import { childEnv, realDeps, tool } from "./env.ts";
import { tempDir, tmuxTempDir } from "./tmp.ts";

/**
 * The longest one test can take, with its cleanup, from the sum of its waits: a tmux start
 * (5 s); the wait for the second rule (5 s); the wait for typed text to show (5 s); the tell
 * at the worst, with a pane read, a text call and an Enter call of 2 s each (the cap on a
 * tmux call here), the 1 s wait, two rounds of three reads (a 1 s wait and a 2 s read each:
 * 18 s) and a second Enter call of 2 s (28 s); the wait for the file (5 s); cleanup (5 s);
 * the check that the previous server exited (2 s) and the check that this one exited (2 s):
 * 57 s. A test file with two such tests has a budget of 2 * 57 s = 114 s.
 */
export const TEST_MS = 57_000;
/** The id is short: a tmux socket path over 107 bytes does not work. */
const ID = "tp-1";
export const SOCKET = `devd-${ID}`;
export const T = '-n it\'s "a" $HOME `x` é ✓ 日本';
const RULE = "─".repeat(40);
/** The system clock, for the runner, the command and the test's own polls. */
const REAL = realDeps({}).clock;
/** The longest any one tmux call of the runner may take in these tests. */
const EXEC_CAP_MS = 2_000;

/**
 * Arguments: out file, extra-Enter file, what to do after the line is read (`clear`, `slow`
 * or `never`), and what the box shows at first (`dim`, `empty`, `wrapped` (a dim suggestion on two lines) or `busy`: a box with the running-turn footer). Each Enter that reaches
 * the script after the first line adds an `E` to the extra-Enter file.
 */
const SCRIPT = `RULE='${RULE}'
DIM=$'\\033[2mTry \\033[0m \\033[39m\\033[49m \\033[2m"fix \\033[0m \\033[39m\\033[49m \\033[2mtypecheck \\033[0m \\033[39m\\033[49m \\033[2merrors"\\033[0m'
box() { printf '%s\\n' "$RULE"; printf '\\033[39m❯\\302\\240%s\\n' "$1"; printf '%s\\n' "$RULE"; }
if [ "$4" = busy ]; then
  box ""
  printf '  \\342\\217\\265\\342\\217\\265 bypass permissions on \\302\\267 esc to interrupt\n'
  # hygiene-allow real-deadline: the pane script plays a streaming answer; no test wait depends on it.
  sleep 8
  exit
fi
if [ "$4" = wrapped ]; then
  printf '%s\\n' "$RULE"
  printf '\\033[39m❯\\302\\240\\033[2mTry "fix the failing typecheck errors in the\\033[0m\\n'
  printf '  \\033[2mpane parser and run the unit tests again"\\033[0m\\n'
  printf '%s\\n' "$RULE"
  printf '\\033[3A\\r\\033[2C'
else
  if [ "$4" = dim ]; then box "$DIM"; else box ""; fi
  printf '\\033[2A\\r\\033[2C'
fi
IFS= read -e -r line
printf '%s' "$line" > "$1"
case "$3" in
  clear) printf '\\n'; box "" ;;
  # hygiene-allow real-deadline: the pane script plays a slow redraw; no test wait depends on it.
  slow) sleep 1.5; printf '\\n'; box "" ;;
esac
end=$((SECONDS + 12))
while [ $SECONDS -lt $end ]; do
  if IFS= read -t 1 -r extra; then echo E >> "$2"; fi
done
`;

/** True when a process with this pid exists (`EPERM` means it exists but is not ours). */
export function serverAlive(pid: number): boolean {
  let exists = true;
  try {
    process.kill(pid, 0);
  } catch (e) {
    exists = typeof e === "object" && e !== null && "code" in e && e.code === "EPERM";
  }
  return exists;
}

/** Null when the server is gone (or never started); else a message once `ms` has passed. */
export async function waitServerGone(
  pid: number | null,
  alive: (pid: number) => boolean,
  ms = 2_000,
): Promise<string | null> {
  if (pid === null) return null;
  // hygiene-allow real-deadline: a poll of a real process; it ends as soon as the process is gone.
  const deadline = REAL.now() + ms;
  while (alive(pid)) {
    if (REAL.now() >= deadline) return `the tmux server ${pid} is still running after ${ms} ms`;
    await REAL.sleep(20);
  }
  return null;
}

/** The pid of the latest rig's server: the next rig starts only when it has exited. */
let lastOwned: number | null = null;

export type RigSeams = {
  alive?: (pid: number) => boolean;
  exitMs?: number;
  tmuxCalls?: string[][];
};

export type Rig = Awaited<ReturnType<typeof rig>>;

export const noRig = async (r: Rig | undefined) => r?.done();

export async function rig(
  mode: "clear" | "slow" | "never",
  first: "dim" | "empty" | "busy" | "wrapped",
  seams?: RigSeams,
) {
  const alive = seams?.alive ?? serverAlive;
  const exitMs = seams?.exitMs ?? 2_000;
  const previous = await waitServerGone(lastOwned, alive, exitMs);
  if (previous !== null) throw new Error(`the previous rig's server did not exit: ${previous}`);
  const dir = tempDir();
  const tmuxDir = tmuxTempDir();
  const script = join(dir, "prompt.sh");
  const out = join(dir, "line");
  const extra = join(dir, "extra");
  writeFileSync(script, SCRIPT);
  // A UTF-8 locale, so tmux and readline keep the characters of the text whole.
  const env = childEnv(dir, { TMUX_TMPDIR: tmuxDir, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" });
  const tmuxWith = (timeoutMs: number, args: string[]) => {
    seams?.tmuxCalls?.push(["-L", SOCKET, ...args]);
    return exec({
      cmd: tool("tmux"),
      args: ["-L", SOCKET, ...args],
      purpose: "test: run tmux on the session's socket",
      timeoutMs,
      env,
    });
  };
  // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
  const tmux = (...args: string[]) => tmuxWith(5_000, args);
  // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
  const capture = () => tmuxWith(2_000, ["capture-pane", "-p", "-J", "-t", SOCKET]);
  // The server runs in the foreground (-D) under run(), which owns its process group from
  // the launch; `cancel` kills that group and resolves once it is reaped.
  const serverArgs = ["-L", SOCKET, "-D"];
  seams?.tmuxCalls?.push(serverArgs);
  const server = execHeld({
    cmd: tool("tmux"),
    args: serverArgs,
    purpose: "test: the tmux server of the rig",
    // hygiene-allow real-deadline: a kill limit for the server; cleanup cancels it long before.
    timeoutMs: 120_000,
    env,
  });
  /** Always: kill-server, the group killed and awaited, then a check that the server exited. */
  const stopAll = async (): Promise<string | null> => {
    let problem: string | null = null;
    try {
      const stopped = await tmux("kill-server");
      if (stopped.exitCode !== 0) problem = `tmux kill-server exit ${stopped.exitCode}`;
    } catch (e) {
      problem = `tmux kill-server: ${e instanceof Error ? e.message : String(e)}`;
    }
    // `cancel` kills the server's group and resolves once it is reaped.
    await server.cancel();
    const gone = await waitServerGone(server.pid(), alive, exitMs);
    lastOwned = server.pid();
    return gone === null ? problem : problem === null ? gone : `${problem}; ${gone}`;
  };
  const afterStart = async () => {
    // hygiene-allow real-deadline: a poll for the server's socket; it ends as soon as the socket is there.
    const socketBy = REAL.now() + 5_000;
    const socket = join(tmuxDir, `tmux-${process.getuid?.() ?? 0}`, SOCKET);
    while (!existsSync(socket) && REAL.now() < socketBy) await REAL.sleep(20);
    if (!existsSync(socket)) throw new Error("the owned tmux server never created its socket");
    lastOwned = server.pid();
    const started = await tmux(
      "new-session",
      "-d",
      "-s",
      SOCKET,
      "--",
      tool("bash"),
      script,
      out,
      extra,
      mode,
      first,
    );
    expect(started.exitCode).toBe(0);
    const until = async (ok: (shown: string) => boolean, ms: number): Promise<string> => {
      let shown = "";
      // hygiene-allow real-deadline: a poll of a real terminal; it ends as soon as the condition holds.
      const deadline = REAL.now() + ms;
      while (REAL.now() < deadline) {
        shown = (await capture()).stdout;
        if (ok(shown)) return shown;
        await REAL.sleep(20);
      }
      throw new Error(`the pane never showed the awaited state; last capture:\n${shown}`);
    };
    const shown = await until((s) => s.split(RULE).length === 3, 5_000);
    expect(shown.split(RULE).length).toBe(3);

    const home = join(dir, "home");
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
    );
    const dbPath = join(home, ".devd", "devd.db");
    const opened = Store.open(dbPath, new FakeClock(1));
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: ID,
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
    });
    opened.value.close();

    const real = createClaudeRunner({
      clock: REAL,
      logger: realDeps({}).logger,
      lockDir: join(home, "locks"),
      model: "m",
      env: { HOME: home, TMUX_TMPDIR: tmuxDir },
      // The runner's tmux calls run with the controlled environment, on the test's socket.
      exec: async (req: RunRequest, _deps: RunDeps) =>
        ok(
          await exec({
            ...req,
            cmd: req.cmd === "tmux" ? tool("tmux") : req.cmd,
            timeoutMs: Math.min(req.timeoutMs, EXEC_CAP_MS),
            env,
          }),
        ),
    });
    /** Runs in the tell, between its text and the next read of the pane: a deterministic edit. */
    const hooks: { afterText: (() => Promise<void>) | null } = { afterText: null };
    let textSent = false;
    const runner: SessionRunner = {
      ...real,
      activity: async () => ok({ quiet_s: 0, tool_running: false }),
      sendKeys: async (ref, keys) => {
        const sent = await real.sendKeys(ref, keys);
        if (keys !== "Enter") textSent = true;
        return sent;
      },
      pane: async (ref, lines, opts) => {
        if (textSent && hooks.afterText !== null) {
          textSent = false;
          await hooks.afterText();
        }
        return real.pane(ref, lines, opts);
      },
    };

    async function tell(text: string) {
      let stdout = "";
      let stderr = "";
      let delivered = 0;
      const deps: CliDeps = {
        clock: REAL,
        env: { HOME: home },
        cwd: "/nonexistent",
        out: (t) => {
          stdout += t;
        },
        err: (t) => {
          stderr += t;
        },
        which: () => null,
        tracker: () => {
          throw new Error("no tracker");
        },
        reviewer: () => {
          throw new Error("no reviewer");
        },
        verifyResults: storedVerifyResults,
        runner: () => runner,
        git: gitRunner,
        codeHost: () => {
          throw new Error("no code host");
        },
        readStdin: async () => "",
      };
      // The text may start with "-n ", so the command line needs "--" before it.
      const code = await tellCommandWith(async () => {
        delivered++;
      })(["eng:A-1", "--pane", "--", text], deps);
      return { code, stdout, stderr, delivered };
    }
    const acked = (): boolean | null => {
      const check = Store.open(dbPath, new FakeClock(1));
      if (!check.ok) throw new Error(check.error.kind);
      try {
        const m = check.value.getMessage(1);
        return m === null ? null : typeof m.acked_at === "number";
      } finally {
        check.value.close();
      }
    };
    const fileText = async (): Promise<string | null> => {
      // hygiene-allow real-deadline: a poll for a file the pane's script writes; it ends as soon as the file is there.
      const by = REAL.now() + 5_000;
      while (!existsSync(out) && REAL.now() < by) await REAL.sleep(20);
      return existsSync(out) ? readFileSync(out, "utf8") : null;
    };
    const extraEnters = (): number =>
      existsSync(extra)
        ? readFileSync(extra, "utf8")
            .split("\n")
            .filter((l) => l === "E").length
        : 0;
    const done = async () => {
      const left = await stopAll();
      rmSync(out, { force: true });
      if (left !== null) throw new Error(`the cleanup failed: ${left}`);
    };
    return {
      tmux,
      until,
      hooks,
      tell,
      acked,
      fileText,
      extraEnters,
      done,
      out,
      serverPid: server.pid(),
    };
  };
  try {
    return await afterStart();
  } catch (e) {
    const left = await stopAll();
    if (left === null) throw e;
    throw new Error(
      `${e instanceof Error ? e.message : String(e)}; the cleanup failed too: ${left}`,
    );
  }
}
