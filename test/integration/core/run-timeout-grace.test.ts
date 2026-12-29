import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { killGroup, run } from "../../../src/core/run.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TIMEOUT = 1000;
const GRACE = 30_000;
/** The real deadline of a wait inside a test, and the runner's limit above it. */
const REAL_DEADLINE_MS = 8000;
const REAL_LIMIT_MS = 15_000;

type Started = ReturnType<typeof start>;

/** Starts `script` under a fake clock. `reap` kills the group, whatever the test did. */
function start(script: string, grace: number | undefined) {
  const clock = new FakeClock(0);
  let seen = "";
  let pid = 0;
  const waiting: { text: string; resolve: () => void }[] = [];
  const seeing = (text: string) =>
    seen.includes(text)
      ? Promise.resolve()
      : new Promise<void>((resolve) => waiting.push({ text, resolve }));
  const done = run(
    {
      cmd: "sh",
      args: ["-c", script],
      purpose: "test: a hook that runs past its timeout",
      timeoutMs: TIMEOUT,
      ...(grace === undefined ? {} : { timeoutGraceMs: grace }),
    },
    {
      clock,
      logger: new MemoryLogger(clock),
      onSpawn: (p) => {
        pid = p;
      },
      onStdout: (t) => {
        seen += t;
        for (const w of waiting) if (seen.includes(w.text)) w.resolve();
      },
    },
  );
  const reap = () => {
    if (pid !== 0) killGroup(pid);
  };
  return { clock, done, seeing, reap };
}

/** Rejects after the real limit, so a hung wait unwinds and the finally block runs. */
function realDeadline(): Promise<never> {
  return new Promise((_, reject) => {
    AbortSignal.timeout(REAL_DEADLINE_MS).addEventListener("abort", () =>
      reject(new Error("the test passed its real deadline")),
    );
  });
}

/** Runs the body under a real deadline, then kills the group and waits for run() to end. */
async function withStarted(
  script: string,
  grace: number | undefined,
  body: (s: Started) => Promise<void>,
) {
  const s = start(script, grace);
  try {
    await Promise.race([
      (async () => {
        // A request run() refuses ends at once: the test then fails on its asserts, not on a hang.
        await Promise.race([s.seeing("F"), s.done]);
        s.clock.advance(TIMEOUT);
        await body(s);
      })(),
      realDeadline(),
    ]);
  } finally {
    s.reap();
    await s.done;
  }
}

const INTERRUPTED = `trap 'echo FAILED sandbox::probe - interrupted; exit 1' INT; echo F; while :; do sleep 0.05; done`;

test(
  "a timed-out command gets SIGINT and prints its last output",
  () =>
    withStarted(INTERRUPTED, GRACE, async ({ done }) => {
      const res = await done;
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.timedOut).toBe(true);
      expect(res.value.signal).toBeNull();
      expect(res.value.stdout).toContain("FAILED sandbox::probe - interrupted");
    }),
  REAL_LIMIT_MS,
);

test(
  "a command that ignores SIGINT is killed after the grace",
  () =>
    withStarted(`trap '' INT; echo F; while :; do sleep 0.05; done`, GRACE, async (s) => {
      s.clock.advance(GRACE - 1);
      let ended = false;
      void s.done.then(() => {
        ended = true;
      });
      await new Promise((r) => setImmediate(r));
      expect(ended).toBe(false);
      s.clock.advance(1);
      const res = await s.done;
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.timedOut).toBe(true);
      expect(res.value.signal).toBe("SIGKILL");
    }),
  REAL_LIMIT_MS,
);

test(
  "a descendant that holds the pipe cannot hold run past the grace",
  async () => {
    // `cat` waits on a fifo nobody writes to, so it holds the output pipe open with no timer;
    // a background command ignores SIGINT. The reap in `withStarted` ends it. The subshell sets
    // the ignore before it forks `cat`, so `cat` never exists with SIGINT at its default. A bare
    // `cat &` has that gap: a SIGINT inside it kills `cat` and lets run() end before the grace.
    const fifo = join(tempDir("run-grace-"), "hold");
    const script = `mkfifo '${fifo}'; trap 'echo FAILED probe; exit 1' INT; (trap '' INT; cat '${fifo}' &); echo F; while :; do sleep 0.05; done`;
    await withStarted(script, GRACE, async (s) => {
      await Promise.race([s.seeing("FAILED probe"), s.done]);
      // The hook has exited; the descendant still holds the pipe, so run() is pending.
      let ended = false;
      void s.done.then(() => {
        ended = true;
      });
      await new Promise((r) => setImmediate(r));
      expect(ended).toBe(false);
      s.clock.advance(GRACE - 1);
      await new Promise((r) => setImmediate(r));
      expect(ended).toBe(false);
      s.clock.advance(1);
      const res = await s.done;
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.timedOut).toBe(true);
      expect(res.value.stdout).toContain("FAILED probe");
    });
  },
  REAL_LIMIT_MS,
);

test(
  "with no grace set, the timeout kills at once",
  () =>
    withStarted(INTERRUPTED, undefined, async ({ done }) => {
      const res = await done;
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.timedOut).toBe(true);
      expect(res.value.signal).toBe("SIGKILL");
      expect(res.value.stdout).not.toContain("FAILED probe");
    }),
  REAL_LIMIT_MS,
);
