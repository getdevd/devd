import { expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";
import type { StopIo } from "../../integration/remote/sshd-stop.ts";

/** Loaded at run time, so a tree without the helper fails these tests by assertion. */
async function load() {
  const mod = await import("../../integration/remote/sshd-stop.ts").catch(() => undefined);
  expect(typeof mod?.stopSshd).toBe("function");
  if (mod === undefined) throw new Error("sshd-stop.ts is missing");
  return mod.stopSshd;
}

/**
 * A virtual clock and a child that exits `stopAfterMs` after the first signal (never when
 * null). The stub itself records when the child exited and when the directory was removed.
 */
function stub(dir: string, stopAfterMs: number | null) {
  let t = 0;
  let signalledAt: number | null = null;
  const seen: { exitedAt: number | null; removedAt: number | null; signals: string[] } = {
    exitedAt: null,
    removedAt: null,
    signals: [],
  };
  const io: StopIo = {
    signal: (sig) => {
      seen.signals.push(sig);
      signalledAt ??= t;
    },
    gone: () => {
      const dead = stopAfterMs !== null && signalledAt !== null && t - signalledAt >= stopAfterMs;
      if (dead) seen.exitedAt ??= t;
      return dead;
    },
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    remove: () => {
      seen.removedAt = t + 1;
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return { io, seen };
}

test("a child that needs over 5 s to stop is gone before the directory is removed", async () => {
  const dir = tempDir("devd-sshd-");
  const { io, seen } = stub(dir, 7_000);
  await (await load())(io);
  expect(seen.exitedAt).toBeGreaterThan(5_000);
  expect(seen.removedAt).toBeGreaterThan(seen.exitedAt ?? Number.POSITIVE_INFINITY);
  expect(existsSync(dir)).toBe(false);
  expect(readdirSync(dirname(dir)).filter((n) => n === basename(dir))).toEqual([]);
});

test("a child that never exits keeps its directory, and the wait ends in an error", async () => {
  const dir = tempDir("devd-sshd-");
  const { io, seen } = stub(dir, null);
  await expect((await load())(io)).rejects.toThrow("did not exit");
  expect(seen.removedAt).toBeNull();
  expect(existsSync(dir)).toBe(true);
  expect(seen.signals).toEqual(["SIGTERM", "SIGKILL"]);
});

test("a signal error does not stop the removal once the child is gone", async () => {
  const dir = tempDir("devd-sshd-");
  const { io, seen } = stub(dir, 0);
  const signal = io.signal;
  io.signal = (sig) => {
    signal(sig);
    throw new Error("no such process");
  };
  await (await load())(io);
  expect(seen.removedAt).not.toBeNull();
  expect(existsSync(dir)).toBe(false);
});
