import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type Clock, FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { syncMachineLocked } from "../../../src/machines/sync.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const V = "9.9.9";

/** Workers at 0.0.1 whose install waits for `open()`; `log` holds each call in order. */
function rig() {
  const lockDir = join(tempDir(), "locks");
  const log: string[] = [];
  const printed: Record<string, string> = {};
  let open: () => void = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const transport: Transport = {
    async exec(machine, argv) {
      if (argv[0] === "gh") return ran(127);
      if (argv[0] === "devd") {
        log.push(`${machine} version`);
        return ran(0, `${printed[machine] ?? "0.0.1"}\n`);
      }
      log.push(`${machine} install`);
      await gate;
      printed[machine] = V;
      return ran(0);
    },
  };
  const store = { getMachinePower: () => null, liveSessions: () => [] };
  /** A clock whose wait lets other work run; it opens the gate at the third wait. */
  let now = 0;
  let waits = 0;
  const clock: Clock = {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      if (++waits === 3) open();
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    timer: () => () => {},
  };
  const sync = (alias: string, c: Clock = clock) =>
    syncMachineLocked(alias, V, { transport, store, releaseRepo: "o/r" }, { lockDir, clock: c });
  return { lockDir, log, sync, open };
}

describe("syncMachineLocked", () => {
  test("a second sync of one machine waits, reads the version again and does not install", async () => {
    const r = rig();
    const [a, b] = await Promise.all([r.sync("w1"), r.sync("w1")]);
    expect(a).toBe(`installed 0.0.1 -> ${V}`);
    expect(b).toBe(`ok ${V}`);
    expect(r.log).toEqual(["w1 version", "w1 install", "w1 version", "w1 version"]);
  });

  test("a sync of another machine does not wait", async () => {
    const r = rig();
    const first = r.sync("w1");
    const second = r.sync("w2");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(r.log).toEqual(["w1 version", "w2 version", "w1 install", "w2 install"]);
    r.open();
    expect(await Promise.all([first, second])).toEqual([
      `installed 0.0.1 -> ${V}`,
      `installed 0.0.1 -> ${V}`,
    ]);
  });

  test("a lock that stays held fails the sync after the wait, with no call to the machine", async () => {
    const r = rig();
    const clock = new FakeClock(0);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(r.lockDir, { recursive: true });
    const held = await acquireLock(
      join(r.lockDir, "machine-sync-w%2F1.lock"),
      { timeoutMs: 0 },
      { clock },
    );
    if (!held.ok) throw new Error("lock not taken");
    const result = await r.sync("w/1", clock);
    expect(result).toStartWith("failed: ");
    expect(result).toContain("machine-sync-w%2F1.lock");
    expect(clock.now()).toBe(600_000);
    expect(r.log).toEqual([]);
    held.value.release();
  });
});
