import { afterAll, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execHeld } from "../../helpers/cli.ts";
import { childEnv, realDeps, tool } from "../../helpers/env.ts";
import * as helper from "../../helpers/tell-pane-rig.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The folders of the rigs this file started: each holds the `prompt.sh` helper of one rig. */
const rigDirs: string[] = [];
async function rig(...args: Parameters<typeof helper.rig>) {
  const r = await helper.rig(...args);
  rigDirs.push(dirname(r.out));
  return r;
}
/** Looked up when called, so a base without the export fails by assertion, not at load. */
function serverAlive(pid: number): boolean {
  expect(helper.serverAlive).toBeDefined();
  return helper.serverAlive(pid);
}
async function waitServerGone(
  pid: number | null,
  alive: (pid: number) => boolean,
): Promise<string | null> {
  expect(helper.waitServerGone).toBeDefined();
  return helper.waitServerGone(pid, alive);
}

const CLOCK = realDeps({}).clock;
/** The server pid of a started rig; a rig that started has one. */
function pidOf(r: { serverPid: number | null }): number {
  if (r.serverPid === null) throw new Error("the rig has no server pid");
  return r.serverPid;
}

const RIG_MS = 50_000;

/** The parent pid of `pid`, or null when it ended or cannot be read. */
function parentOf(pid: number): number | null {
  try {
    const m = /^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m === null ? null : Number(m[1]);
  } catch {
    return null;
  }
}

/**
 * The pids of the helpers whose command line names the `prompt.sh` in `dir`. A shell that
 * has forked and not yet run `exec` shows the command line of its parent. Under host load
 * that window is long enough to be seen, so such a child is not a second helper: only a
 * process whose parent is not itself a match counts.
 */
function helperPids(dir: string): number[] {
  const found: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readFileSync(`/proc/${name}/cmdline`, "utf8").includes(`${dir}/prompt.sh`)) {
        found.push(Number(name));
      }
    } catch {
      // The process ended between the listing and the read.
    }
  }
  return found.filter((pid) => {
    const parent = parentOf(pid);
    return parent === null || !found.includes(parent);
  });
}

/** Polls until no helper of `dir` is left; true when it is gone within `ms`. */
async function pollHelperGone(dir: string, ms: number): Promise<boolean> {
  // hygiene-allow real-deadline: a poll of a real process; it ends as soon as the process is gone.
  const deadline = CLOCK.now() + ms;
  while (helperPids(dir).length > 0) {
    if (CLOCK.now() >= deadline) return false;
    await CLOCK.sleep(20);
  }
  return true;
}

/** True when no process is left in the group `pgid` within `ms`. */
async function pollGroupGone(pgid: number, ms: number): Promise<boolean> {
  // hygiene-allow real-deadline: a poll of a real process group; it ends as soon as the group is gone.
  const deadline = CLOCK.now() + ms;
  for (;;) {
    try {
      process.kill(-pgid, 0);
    } catch (e) {
      if (typeof e === "object" && e !== null && "code" in e && e.code === "ESRCH") return true;
    }
    if (CLOCK.now() >= deadline) return false;
    await CLOCK.sleep(20);
  }
}

/**
 * Null when the helper of `dir` is gone within `ms`. Else it kills the helper's process
 * group (the helper leads its own session, so this reaches its children), waits for the
 * group to end and returns the pids it found.
 */
async function waitHelperGone(dir: string, ms: number): Promise<number[] | null> {
  if (await pollHelperGone(dir, ms)) return null;
  const left = helperPids(dir);
  for (const pid of left) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGCONT");
        process.kill(target, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const pid of left) {
    if (!(await pollGroupGone(pid, 5_000))) {
      throw new Error(`the process group ${pid} of the helper in ${dir} did not end after SIGKILL`);
    }
  }
  return left;
}

afterAll(async () => {
  const left: number[] = [];
  for (const dir of rigDirs) left.push(...((await waitHelperGone(dir, 5_000)) ?? []));
  expect(left).toEqual([]);
});

test("a helper that takes 2 seconds to exit is stopped and awaited", async () => {
  const dir = tempDir();
  const script = join(dir, "prompt.sh");
  // The helper ends on TERM only after 2 s, as a slow shell does; it never ends on its own.
  // hygiene-allow real-deadline: the helper's own slow exit; no test wait depends on its length.
  writeFileSync(script, "trap 'sleep 2; exit 0' TERM\nwhile true; do sleep 0.1; done\n");
  rigDirs.push(dir);
  const held = execHeld({
    cmd: tool("bash"),
    args: [script],
    purpose: "test: the slow helper",
    // hygiene-allow real-deadline: a kill limit for the helper; the cancel below ends it long before.
    timeoutMs: 60_000,
    env: childEnv(dir, {}),
  });
  const until = CLOCK.now() + 5_000;
  while (helperPids(dir).length === 0 && CLOCK.now() < until) await CLOCK.sleep(20);
  expect(helperPids(dir).length).toBe(1);
  await held.cancel();
  expect(await waitHelperGone(dir, 5_000)).toBeNull();
}, 20_000);

test("waitServerGone passes a null pid at once without a probe", async () => {
  const seen: number[] = [];
  expect(
    await waitServerGone(null, (p) => {
      seen.push(p);
      return true;
    }),
  ).toBeNull();
  expect(seen).toEqual([]);
});

test("waitServerGone reports a server that stays and passes one that goes", async () => {
  const stay: number[] = [];
  const t0 = CLOCK.now();
  const msg = await waitServerGone(4242, (p) => {
    stay.push(p);
    return true;
  });
  const took = CLOCK.now() - t0;
  expect(msg).toBe("the tmux server 4242 is still running after 2000 ms");
  expect(took).toBeGreaterThanOrEqual(2000);
  expect(took).toBeLessThan(3000);
  expect(stay.length).toBeGreaterThan(1);
  expect(stay.every((p) => p === 4242)).toBe(true);

  const go: number[] = [];
  let calls = 0;
  const gone = await waitServerGone(4242, (p) => {
    go.push(p);
    return calls++ < 2;
  });
  expect(gone).toBeNull();
  expect(go).toEqual([4242, 4242, 4242]);
}, 10_000);

test(
  "a rig's server is alive until done() and gone after it",
  async () => {
    const r = await rig("clear", "empty");
    const pid = pidOf(r);
    expect(typeof r.serverPid).toBe("number");
    expect(serverAlive(pid)).toBe(true);
    await r.done();
    expect(serverAlive(pid)).toBe(false);
  },
  RIG_MS,
);

test(
  "done() fails when the server seems to survive",
  async () => {
    let survive = false;
    const r = await rig("clear", "empty", {
      alive: (p) => survive || serverAlive(p),
      exitMs: 200,
    });
    const pid = pidOf(r);
    survive = true;
    const err = await r.done().then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toContain("the cleanup failed:");
    expect(err?.message).toContain(`the tmux server ${pid} is still running after 200 ms`);
    expect(serverAlive(pid)).toBe(false);
  },
  RIG_MS,
);

test(
  "a new rig does not start while the previous server seems to run",
  async () => {
    let survive = false;
    const first = await rig("clear", "empty", {
      alive: (p) => survive || serverAlive(p),
      exitMs: 200,
    });
    const pid = pidOf(first);
    const tmuxCalls: string[][] = [];
    const blocked = async () => {
      const err = await rig("clear", "empty", { alive: () => true, exitMs: 200, tmuxCalls }).then(
        () => null,
        (e: Error) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(err?.message).toContain("the previous rig's server did not exit:");
      expect(err?.message).toContain(String(pid));
      expect(tmuxCalls).toEqual([]);
    };
    await blocked();
    survive = true;
    await expect(first.done()).rejects.toThrow();
    await blocked();
    const last = await rig("clear", "empty");
    await last.done();
  },
  RIG_MS,
);
