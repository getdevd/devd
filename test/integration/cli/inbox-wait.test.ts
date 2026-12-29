import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireLock } from "../../../src/core/locks.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { childEnv, realDeps, recordChild } from "../../helpers/env.ts";
import { killGroupQuietly } from "../../helpers/proc.ts";
import { pollUntil, realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000bb";
const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");
/** The deadline of each of the four waits below. */
const DEADLINE_MS = 5_000;
/** The longest a child may run: the four waits, then the kill. */
const CHILD_MS = 25_000;
/** The test: four waits of 5 s each, the setup, and the cleanup. Below `budget_s` of the manifest. */
const TEST_MS = 28_000;

/** Every child the test started, so the test can end them all. */
const started: { done: Promise<unknown>; pid: () => number; exited: () => number | null }[] = [];

function start(home: string) {
  let pid = 0;
  let code: number | null = null;
  const done = run(
    {
      cmd: process.execPath,
      args: [MAIN, "inbox", "--wait"],
      purpose: "test: devd inbox --wait as a real process",
      timeoutMs: CHILD_MS,
      env: childEnv(home, {
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: ID,
        DEVD_ROLE: "tl",
        DEVD_PROJECT: "P",
      }),
    },
    {
      ...realDeps({}),
      onSpawn: (p) => {
        pid = p;
        recordChild(p);
      },
    },
  ).then((res) => {
    code = res.ok ? (res.value.exitCode ?? -1) : -2;
    return res;
  });
  const child = { done, pid: () => pid, exited: () => code };
  started.push(child);
  return child;
}

test(
  "a killed wait frees its lock at once; the next call takes it and a third prints waiting",
  async () => {
    const home = tempDir("devd-inbox-wait-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(join(home, ".devd", "config.json"), "{}");
    const opened = Store.open(join(home, ".devd", "devd.db"), realClock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: ID,
      name: "tl:P",
      role: "tl",
      card_id: null,
      project: "P",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: home,
      status: "running",
      started_at: 1,
    });
    opened.value.close();
    const lockFile = join(home, ".devd", "waits", `${ID}.lock`);
    // The holder writes its record only after it has the lock, so a record means "held". A probe
    // that tried the lock could take it from the process under test.
    const held = async () => existsSync(lockFile) && readFileSync(lockFile, "utf8") !== "";
    const heldNow = async (ms: number) => {
      const until = realClock.now() + ms;
      while (realClock.now() < until) {
        if (await held()) return true;
        await realClock.sleep(25);
      }
      return false;
    };

    try {
      const first = start(home);

      expect(await heldNow(DEADLINE_MS)).toBe(true);
      process.kill(first.pid(), "SIGKILL");
      expect(await pollUntil(() => first.exited() !== null, DEADLINE_MS)).toBe(true);

      // The system dropped the lock; taking it is one atomic step, so this call gets it.
      const taken = await acquireLock(lockFile, { timeoutMs: 0 }, { clock: realClock });
      expect(taken.ok).toBe(true);
      if (taken.ok) taken.value.release();

      const second = start(home);
      expect(await heldNow(DEADLINE_MS)).toBe(true);
      const third = start(home);
      expect(await pollUntil(() => third.exited() !== null, DEADLINE_MS)).toBe(true);
      expect(third.exited()).toBe(0);
      const out = await third.done;
      expect(out.ok && out.value.stdout).toBe("waiting: a wait is already active; end the turn\n");
      expect(second.exited()).toBeNull();
      process.kill(second.pid(), "SIGKILL");
      await second.done;
    } finally {
      // A failed assertion must not leave a wait running: end every child and await it.
      for (const c of started) if (c.exited() === null && c.pid() > 0) killGroupQuietly(c.pid());
      await Promise.all(started.map((c) => c.done));
    }
  },
  TEST_MS,
);
