/** supervise_start and supervise_wait of scripts/test-run.sh: one slot directory per run. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * Longest chain of waits in one test: the overlap test runs two pairs; each pair has a
 * barrier bound of 20 s, a poll of 10 s for the result files and a 0.5 s delay, 30.5 s, so
 * 61 s. The wait test has one fixture bound of 30 s. With the setup under the 110 s budget.
 */
const PAIR_MS = 70_000;
const WAIT_MS = 35_000;
const KILL_MS = 1_000;
const SCRIPT = join(REPO_ROOT, "scripts/test-run.sh");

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

/** Kills the shell's descendants and its group until none is alive. */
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
 * Runs `script` in a shell in a session of its own, after sourcing the gate in lib mode; kills
 * what it left. perl makes the session, as the gate itself does: macOS has no setsid.
 */
async function inShell(dir: string, script: string, timeoutMs: number, hook?: string) {
  const pidFile = join(dir, "pgid");
  try {
    const r = await exec({
      cmd: "perl",
      args: [
        "-MPOSIX",
        "-e",
        "POSIX::setsid(); exec @ARGV",
        "bash",
        "-c",
        `echo $$ > "${pidFile}"\nsource "${SCRIPT}"\n${script}`,
      ],
      purpose: "test: a shell that sources the test gate's functions",
      timeoutMs,
      cwd: REPO_ROOT,
      env: childEnv(join(dir, "home"), {
        TMPDIR: dir,
        DEVD_TEST_RUN_LIB: "1",
        DEVD_GATE_LOCK: join(dir, "gate.lock"),
        ...(hook ? { DEVD_TEST_WAIT_HOOK: hook } : {}),
      }),
    });
    return { code: r.exitCode, out: r.stdout, err: r.stderr };
  } finally {
    await killOwned(pidFile);
    await killFixtures(join(dir, "pidlog"));
  }
}

/** Kills the groups of the fixtures, which are session leaders and so left the shell's tree, and awaits them. */
async function killFixtures(pidLog: string): Promise<void> {
  if (!existsSync(pidLog)) return;
  const pids = readFileSync(pidLog, "utf8")
    .split("\n")
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 1);
  for (let round = 0; round < 50 && pids.some(isAlive); round++) {
    for (const pid of pids) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // The group has ended.
      }
    }
    // The process table look takes a few milliseconds, which lets the kills land.
    await treeOf(1);
  }
}

function freshDir(): string {
  const dir = tempDir();
  mkdirSync(join(dir, "home"));
  return dir;
}

function facts(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) m.set(line.slice(0, i), line.slice(i + 1));
  }
  return m;
}

/** A fixture that marks itself ready, waits for the other's mark (20 s bound), then ends. */
function barrierFixture(dir: string, name: string, tail: string) {
  const file = join(dir, name);
  writeFileSync(
    file,
    [
      "#!/bin/bash",
      `echo $$ >> "${dir}/pidlog"`,
      'd=$1; echo $$ > "$d/pid-$2"; echo "$$ $(date +%s)" >> "$DEVD_TEST_RUN_PIDS"; touch "$d/ready-$2"',
      "n=0",
      `while [ ! -e "$d/ready-$3" ] && [ $n -lt 200 ]; do sleep 0.1; n=$((n+1)); done`,
      `[ -e "$d/ready-$3" ] || exit 99`,
      tail,
      "",
    ].join("\n"),
  );
  return file;
}

describe("scripts/test-run.sh slots", () => {
  test(
    "two overlapping runs keep their state apart and freeze their result at the end",
    async () => {
      const dir = freshDir();
      // hygiene-allow real-deadline: the 0.5 s is a fixture run time that the test only bounds from below.
      const fix1 = barrierFixture(dir, "fix1", "sleep 0.5; exit 0");
      const fix2 = barrierFixture(dir, "fix2", "exit 3");
      // hygiene-allow real-deadline: the 0.5 s delay is the point of the test; the result must not grow with it.
      const script = `
pair() {
  local rd=$1 first=$2 s1 s2
  mkdir -p "$rd"
  supervise_start 100 "label one" bash "${fix1}" "$rd" a b
  s1=$slot_id
  supervise_start 200 "label two" bash "${fix2}" "$rd" b a
  s2=$slot_id
  echo "s1=$s1"; echo "s2=$s2"
  for s in $s1 $s2; do
    echo "label$s=$(cat "$state/slot-$s/label")"
    echo "deadline$s=$(cat "$state/slot-$s/deadline")"
    echo "leader$s=$state/slot-$s/leader"
    echo "leadervalue$s=$(cut -d' ' -f1 "$state/slot-$s/leader")"
    echo "exit$s=$state/slot-$s/exit"
    echo "pids$s=$state/slot-$s/pids"
  done
  for _ in $(seq 100); do
    [ -f "$state/slot-$s1/result" ] && [ -f "$state/slot-$s2/result" ] && break
    sleep 0.1
  done
  local r1 r2
  for s in $s1 $s2; do
    echo "exitval$s=$(cat "$state/slot-$s/exit")"
    echo "pidsval$s=$(cut -d' ' -f1 "$state/slot-$s/pids" | tr '\\n' ,)"
  done
  echo "fixpid$s1=$(cat "$rd/pid-a")"; echo "fixpid$s2=$(cat "$rd/pid-b")"
  r1=$(cat "$state/slot-$s1/result"); r2=$(cat "$state/slot-$s2/result")
  echo "saved$s1=$r1"; echo "saved$s2=$r2"
  sleep 0.5
  local f l
  [ "$first" = 2 ] && { f=$s2; l=$s1; } || { f=$s1; l=$s2; }
  for s in $f $l; do
    supervise_wait "$s"
    echo "got$s=$run_ms $run_code $run_late"
  done
  [ "$(cat "$state/slot-$s1/result")" = "$r1" ] && [ "$(cat "$state/slot-$s2/result")" = "$r2" ] && echo "same$s1=yes"
}
pair "${dir}/rd1" 1
pair "${dir}/rd2" 2
`;
      const r = await inShell(dir, script, PAIR_MS);
      expect(r.code).toBe(0);
      const f = facts(r.out);
      const pairs: [string, string][] = [
        ["1", "2"],
        ["3", "4"],
      ];
      for (const [a, b] of pairs) {
        expect(f.get(`label${a}`)).toBe("label one");
        expect(f.get(`label${b}`)).toBe("label two");
        expect(f.get(`deadline${a}`)).toBe("100000");
        expect(f.get(`deadline${b}`)).toBe("200000");
        for (const k of ["leader", "exit", "pids"]) {
          expect(f.get(`${k}${a}`)).not.toBe(f.get(`${k}${b}`));
        }
        // Each file holds only its own run's data: its fixture's pid, and its own exit code.
        expect(f.get(`leadervalue${a}`)).toBe(f.get(`fixpid${a}`));
        expect(f.get(`leadervalue${b}`)).toBe(f.get(`fixpid${b}`));
        expect(f.get(`pidsval${a}`)).toBe(`${f.get(`fixpid${a}`)},`);
        expect(f.get(`pidsval${b}`)).toBe(`${f.get(`fixpid${b}`)},`);
        expect(f.get(`exitval${a}`)).toBe("0");
        expect(f.get(`exitval${b}`)).toBe("3");
        const one = (f.get(`saved${a}`) ?? "").split(" ");
        const two = (f.get(`saved${b}`) ?? "").split(" ");
        expect(one).toHaveLength(3);
        expect(two).toHaveLength(3);
        expect(Number(one[0])).toBeGreaterThanOrEqual(400);
        expect(Number(one[0])).toBeLessThan(20_000);
        expect([one[1], one[2]]).toEqual(["0", "0"]);
        expect([two[1], two[2]]).toEqual(["3", "0"]);
        expect(f.get(`got${a}`)).toBe(f.get(`saved${a}`));
        expect(f.get(`got${b}`)).toBe(f.get(`saved${b}`));
        expect(f.get(`same${a}`)).toBe("yes");
      }
    },
    PAIR_MS + 5_000,
  );

  test(
    "the wait blocks until the command ends and returns its exit code",
    async () => {
      const dir = freshDir();
      const fixture = join(dir, "fixture");
      writeFileSync(
        fixture,
        [
          "#!/bin/bash",
          `d="${dir}"`,
          'echo $$ >> "$d/pidlog"',
          "n=0",
          'while [ ! -s "$d/code" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done',
          'touch "$d/ended"',
          'exit "$(cat "$d/code")"',
          "",
        ].join("\n"),
      );
      // hygiene-allow real-deadline: the controller delay lets a wait that returns early be seen; no result depends on its length.
      const script = `
hook() {
  (
    sleep 0.5
    if [ -e "${dir}/returned" ]; then echo returned >"${dir}/probe"; else echo absent >"${dir}/probe"; fi
    n=$((RANDOM % 200 + 20))
    echo "$n" >"${dir}/saved"
    echo "$n" >"${dir}/code"
  ) >/dev/null 2>&1 9>&- &
}
supervise_start 100 "waiting" bash "${fixture}"
supervise_wait "$slot_id"
touch "${dir}/returned"
echo "run_code=$run_code"
`;
      const r = await inShell(dir, script, WAIT_MS, "hook");
      expect(r.code).toBe(0);
      expect(readFileSync(join(dir, "probe"), "utf8").trim()).toBe("absent");
      const saved = readFileSync(join(dir, "saved"), "utf8").trim();
      expect(facts(r.out).get("run_code")).toBe(saved);
      expect(existsSync(join(dir, "ended"))).toBe(true);
    },
    WAIT_MS + 5_000,
  );
});
