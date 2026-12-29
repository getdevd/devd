/** scripts/test-run.sh with DEVD_TEST_RUN_LIB=1: a test sources it, and the gate does not start. */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { boundedRun, GATE_RUN_BOUND_MS } from "../../helpers/gate-bound.ts";
import { execBounded } from "../../helpers/gate-exec.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { realClock, withDeadline } from "../../helpers/race.ts";
import { sessionIdOf } from "../../helpers/session-id.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * Longest chain of waits in one test: git init (1 s), one gate run (GATE_RUN_BOUND_MS, 20 s)
 * and the cleanup (at most 5 looks of 1 s), 26 s. The longest test makes two shell calls
 * (20 s each, each with a cleanup of at most 5 s): 50 s. With the file's setup, under the
 * 80 s budget: the hung-child test always takes the 20 s bound, and the normal runs of the other
 * tests add about 22 s before it. A gate run that is alive at
 * the bound is hung and fails the test; a loaded host needs about 4 s, so 3 s was too short.
 */
const GIT_MS = 1_000;
const KILL_MS = 1_000;
const SCRIPT = join(REPO_ROOT, "scripts/test-run.sh");
/** The watchdog aborts the call this long after the bound, if the helper has not failed it. */
const WATCHDOG_AFTER_MS = 5_000;
/** The real bound the hung-child test gives the helper: long enough for the child to connect. */
const HUNG_BOUND_MS = 4_000;

/** The pids under `root` (itself included) by parent links, from one look at the process table. */
async function treeOf(root: number): Promise<number[]> {
  const ps = await exec({
    cmd: "ps",
    args: ["-A", "-o", "pid=,ppid="],
    purpose: "test: list the processes a test shell started",
    timeoutMs: KILL_MS,
    env: childEnv("/nonexistent/devd-test-home"),
  });
  const kids = new Map<number, number[]>();
  for (const line of ps.stdout.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid === undefined || ppid === undefined || Number.isNaN(pid) || Number.isNaN(ppid))
      continue;
    kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  }
  const found = [root];
  for (let i = 0; i < found.length; i++) found.push(...(kids.get(found[i] ?? 0) ?? []));
  return found;
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Ends everything a shell started by `inGroup` left, whatever session it moved to (the
 * gate's watchdog and each supervised command start their own): it takes the shell's
 * descendants, kills them and its group, and looks again until none is alive. Only a
 * tree under a pid this file started is signalled. A pid that is not a child of ours is
 * waited on by polling, since the shell's own parent (setsid) reaps the shell.
 */
async function killOwned(pidFile: string): Promise<void> {
  if (!existsSync(pidFile)) return;
  const root = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isInteger(root) || root <= 1) return;
  for (let round = 0; round < 5; round++) {
    const pids = (await treeOf(root)).filter(isAlive);
    if (pids.length === 0) return;
    for (const pid of pids.reverse()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    try {
      process.kill(-root, "SIGKILL");
    } catch {
      // The group has already ended.
    }
  }
}

/**
 * Runs `script` in `bash -c` in a session of its own; the shell writes its pid (its group id)
 * to `pidFile` first. perl makes the session, as the gate itself does: macOS has no setsid.
 */
async function inGroup(
  dir: string,
  script: string,
  env: Record<string, string>,
  cwd: string,
): Promise<{ code: number | null; out: string; err: string }> {
  const pidFile = join(dir, `pgid-${Math.random().toString(36).slice(2)}`);
  try {
    const r = await execBounded({
      cmd: "perl",
      args: [
        "-MPOSIX",
        "-e",
        "POSIX::setsid(); exec @ARGV",
        "bash",
        "-c",
        `echo $$ > "${pidFile}"\n${script}`,
      ],
      purpose: "test: a shell that sources the test gate's functions",
      cwd,
      env: childEnv(join(dir, "home"), { TMPDIR: dir, ...env }),
    });
    return { code: r.exitCode, out: r.stdout, err: r.stderr };
  } finally {
    await killOwned(pidFile);
  }
}

function facts(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) m.set(line.slice(0, i), line.slice(i + 1));
  }
  return m;
}

function freshDir(): string {
  const dir = tempDir();
  mkdirSync(join(dir, "home"));
  return dir;
}

describe("scripts/test-run.sh test hook", () => {
  test("sourcing defines the functions and starts no lock, watchdog or timer; supervise runs a command", async () => {
    const dir = freshDir();
    const lock = join(dir, "gate.lock");
    const outFile = join(dir, "probe.out");
    const mark = `mark-${crypto.randomUUID()}`;
    const r = await inGroup(
      dir,
      [
        `source "${SCRIPT}"`,
        "src=$?",
        'echo "src=$src"',
        "echo \"funcs=$(declare -F supervise end_current sweep | tr '\\n' ' ')\"",
        `if test -e "${lock}"; then echo lock=yes; else echo lock=no; fi`,
        'pgrep -P $$ > "$state/kids"',
        'echo "pgrep_rc=$?"',
        'echo "kids=$(wc -l < "$state/kids")"',
        `MARK='${mark}' OUTFILE='${outFile}' supervise 5 probe sh -c 'printf "%s" "$MARK" > "$OUTFILE"'`,
        'echo "run_code=$run_code"',
        'echo "run_late=$run_late"',
        'echo "exit_file=$(test -f "$state/slot-1/exit" && echo yes || echo no)"',
      ].join("\n"),
      { DEVD_TEST_RUN_LIB: "1", DEVD_GATE_LOCK: lock },
      REPO_ROOT,
    );
    expect(r.code).toBe(0);
    const f = facts(r.out);
    expect(f.get("src")).toBe("0");
    expect(f.get("funcs")?.trim()).toBe("supervise end_current sweep");
    expect(f.get("lock")).toBe("no");
    // pgrep exits 1 when nothing matches; any other status is a failed look, not an empty list.
    expect(f.get("pgrep_rc")).toBe("1");
    expect(f.get("kids")?.trim()).toBe("0");
    expect(readFileSync(outFile, "utf8")).toBe(mark);
    expect(f.get("run_code")).toBe("0");
    expect(f.get("run_late")).toBe("0");
    expect(f.get("exit_file")).toBe("yes");
  });

  test("sourcing returns before argument parsing; a normal run rejects the same argument", async () => {
    const dir = freshDir();
    const lock = join(dir, "gate.lock");
    const hook = await inGroup(
      dir,
      [
        `source "${SCRIPT}" --bogus-flag`,
        "src=$?",
        'echo "src=$src"',
        'echo "supervise=$(declare -F supervise)"',
      ].join("\n"),
      { DEVD_TEST_RUN_LIB: "1", DEVD_GATE_LOCK: lock },
      REPO_ROOT,
    );
    const f = facts(hook.out);
    expect(f.get("src")).toBe("0");
    expect(f.get("supervise")).toBe("supervise");
    const plain = await inGroup(
      dir,
      `bash "${SCRIPT}" --bogus-flag`,
      { DEVD_GATE_LOCK: lock },
      REPO_ROOT,
    );
    expect(plain.code).toBe(2);
    expect(plain.err).toContain("unknown option: --bogus-flag");
  });

  test("an unknown option is rejected before the limits command or bun runs", async () => {
    const dir = freshDir();
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const marker = join(dir, "marker");
    const stub = (name: string): string => {
      const path = join(bin, name);
      writeFileSync(path, `#!/bin/sh\necho ${name} >> "${marker}"\n`);
      chmodSync(path, 0o755);
      return path;
    };
    const limits = stub("limits");
    stub("bun");
    // The script exits at once and starts no child, so no process group is needed.
    const r = await execBounded({
      cmd: "bash",
      args: ["-c", `PATH="${bin}:$PATH" bash "${SCRIPT}" --bogus-flag`],
      purpose: "test: run the test gate with an unknown option",
      cwd: REPO_ROOT,
      env: childEnv(join(dir, "home"), {
        TMPDIR: dir,
        DEVD_GATE_LOCK: join(dir, "gate.lock"),
        DEVD_TEST_RUN_LIMITS_CMD: limits,
      }),
    });
    const run = { code: r.exitCode, err: r.stderr };
    expect(run.code).toBe(2);
    expect(run.err).toContain("unknown option: --bogus-flag");
    expect(existsSync(marker)).toBe(false);
  });

  test("control: a normal run holds the lock, a ceiling timer and a hold watchdog, which the hook shell lacks", async () => {
    const dir = freshDir();
    const root = join(dir, "root");
    for (const sub of ["scripts", "lint", "test/integration", "test/unit"])
      mkdirSync(join(root, sub), { recursive: true });
    cpSync(SCRIPT, join(root, "scripts/test-run.sh"));
    cpSync(join(REPO_ROOT, "lint/test-tiers.ts"), join(root, "lint/test-tiers.ts"));
    symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
    writeFileSync(join(root, "test/integration/manifest.json"), "[]");
    writeFileSync(join(root, "test/unit/a.test.ts"), "");
    const lock = join(dir, "gate.lock");
    const log = join(dir, "fixture.log");
    const gateScript = join(root, "scripts/test-run.sh");
    // The fixture stands in for bun. It finds the gate among its ancestors and lists the gate's children.
    const fixture = join(dir, "fixture");
    writeFileSync(
      fixture,
      [
        "#!/bin/bash",
        `if test -e "${lock}"; then echo lock=yes; else echo lock=no; fi >> "${log}"`,
        "anc=' '",
        "p=$$",
        "gate=''",
        'while [ "$p" -gt 1 ]; do',
        '  anc="$anc$p "',
        '  case "$(ps -o args= -p "$p")" in *"bash $GATE_SCRIPT"*) gate=$p ;; esac',
        '  p=$(ps -o ppid= -p "$p" | tr -d " ")',
        "done",
        `echo "gate=$gate" >> "${log}"`,
        `echo "gate_sid=$(${sessionIdOf('"$gate"')})" >> "${log}"`,
        // Only `-o pid,ppid,comm` and getsid work on macOS too: it has no --ppid, and its
        // comm is the full path.
        "ps -A -o pid=,ppid=,comm= | while read -r pid ppid comm; do",
        '  [ "$ppid" = "$gate" ] || continue',
        '  case "$anc" in *" $pid "*) continue ;; esac',
        `  sid=$(${sessionIdOf('"$pid"')}) || continue`,
        `  echo "child=$pid $sid \${comm##*/} $(ps -o args= -p "$pid")" >> "${log}"`,
        "done",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(fixture, 0o755);
    const git = await exec({
      cmd: "git",
      args: ["init", "-q", root],
      purpose: "test: a git checkout for the gate's reports",
      timeoutMs: GIT_MS,
      env: childEnv(join(dir, "home")),
    });
    expect(git.exitCode).toBe(0);
    const r = await inGroup(
      dir,
      `bash "${gateScript}"`,
      {
        GATE_SCRIPT: gateScript,
        DEVD_GATE_LOCK: lock,
        DEVD_TEST_RUN_BUN: fixture,
        DEVD_TEST_RUN_LOAD: "0.5",
        DEVD_TEST_RUN_CORES: "8",
        DEVD_TEST_RUN_LIMITS_CMD: "true",
        DEVD_TEST_RUN_ADMIT_WAIT: "0",
        DEVD_TEST_RUN_SNAP_CMD: "false",
      },
      root,
    );
    expect(r.code).toBe(0);
    const lines = readFileSync(log, "utf8").split("\n");
    expect(lines).toContain("lock=yes");
    const gateSid = lines.find((l) => l.startsWith("gate_sid="))?.slice("gate_sid=".length);
    expect(gateSid).toBeDefined();
    const kids = lines
      .filter((l) => l.startsWith("child="))
      .map((l) => l.slice("child=".length).split(" "))
      .map(([pid, sid, comm, ...args]) => ({ pid, sid, comm, args: args.join(" ") }));
    // The ceiling timer: one perl child. The hold watchdog: the other child, in its own session.
    expect(kids.filter((k) => k.comm === "perl")).toHaveLength(1);
    // (A fork of the gate shell runs the fixture itself, so it is not counted: it is an ancestor.)
    // A short-lived helper (a sleep, a ps) may be there for a moment, in the gate's own session.
    // Apart from the timer, the one child in another session is the watchdog.
    const others = kids.filter((k) => k.comm !== "perl" && k.sid !== gateSid);
    expect(others).toHaveLength(1);
    const gatePid = lines.find((l) => l.startsWith("gate="))?.slice("gate=".length);
    // It is a bash that was handed the gate's pid, and it runs in a session of its own.
    expect(others[0]?.args).toMatch(new RegExp(`^bash -c hold_watchdog .* ${gatePid} `));
  });

  /* hung child: the exact bound proof is the fake-clock unit test (test/unit/helpers/gate-bound.test.ts); this one has no wall-time assertion */
  test("a real child that never ends is failed by the helper at its bound and killed", async () => {
    const dir = tempDir();
    const home = join(dir, "home");
    const sock = join(dir, "alive.sock");
    // The child connects to this socket and keeps the connection while it lives. The
    // operating system closes the connection when the child process ends, so "closed"
    // shows that the process is gone and not only quiet.
    const gone = Promise.withResolvers<void>();
    let connected = false;
    const server = Bun.listen({
      unix: sock,
      socket: {
        open() {
          connected = true;
        },
        data() {},
        close() {
          gone.resolve();
        },
      },
    });
    const abort = new AbortController();
    let pid = 0;
    let state = "pending";
    let reason = "";
    const call = boundedRun(
      {
        // The child is this runtime itself, held open by an interval that never stops.
        cmd: process.execPath,
        // The child holds a connection to the test's socket and stays alive.
        args: ["-e", "require('node:net').connect(process.env.ALIVE); setInterval(() => {}, 1e6);"],
        purpose: "test: a child that never ends",
        env: childEnv(home, { ALIVE: sock }),
      },
      // The same helper and the same real kill, with a short real bound: the 20 s constant
      // itself is proved by the fake-clock unit test.
      // hygiene-allow real-deadline: the test asserts that a real hung child is killed at this bound.
      (input, deps) => {
        // The helper must hand the fixed bound on; only the real wait is shortened here.
        expect(input.timeoutMs).toBe(GATE_RUN_BOUND_MS);
        return run({ ...input, timeoutMs: HUNG_BOUND_MS }, deps);
      },
      {
        clock: realClock,
        logger: new MemoryLogger(realClock),
        onSpawn: (p) => {
          pid = p;
        },
        signal: abort.signal,
      },
    ).then(
      () => {
        state = "resolved";
      },
      (e: Error) => {
        state = "rejected";
        reason = e.message;
      },
    );
    // An independent real watchdog, so the test cannot hang. Aborting makes run() kill and
    // reap the child's group, so the test never signals a pid itself.
    const cancelWatchdog = realClock.timer(HUNG_BOUND_MS + WATCHDOG_AFTER_MS, () => abort.abort());
    try {
      await call;
      expect(pid).toBeGreaterThan(1);
      expect(state).toBe("rejected");
      // An abort ends the child without the timeout flag, so a rejection with the bound
      // message comes from the helper's own bound, not from the watchdog.
      expect(abort.signal.aborted).toBe(false);
      expect(reason).toContain(`${GATE_RUN_BOUND_MS} ms bound`);
      // The child connected before the bound, then was killed: the connection it held is closed.
      expect(connected).toBe(true);
      await withDeadline("the child's connection to close", gone.promise, 5_000);
    } finally {
      abort.abort();
      await call;
      server.stop(true);
      cancelWatchdog();
    }
  });
});
