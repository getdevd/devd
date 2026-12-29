import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { hostSlotLock } from "../../../src/core/slot-ports.ts";
import { execHeld, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { waitForFile } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// DEVD_Q_MSG_NO_FLOCK makes the base commit act as a host with no `flock` program.
const NO_FLOCK = { DEVD_Q_MSG_NO_FLOCK: "1" };
const WAIT_MS = 8_000;
/** A kill limit: the test cancels the holder child long before. */
const HOLDER_LIFETIME_MS = 20_000;

/**
 * The take waits on a fake clock, so a refused take ends at once and fails by assertion, not by
 * the test timeout: the real wait is 30 s.
 */
const lockWith = () => hostSlotLock({ clock: new FakeClock(0), env: NO_FLOCK });

describe("the box slot lock on a host with no flock program", () => {
  test("a leftover slots.lock.d does not stop the take", async () => {
    const dir = tempDir("devd-slot-lock-");
    mkdirSync(join(dir, "slots.lock.d"));
    const taken = await lockWith()(dir);
    expect(taken.ok).toBe(true);
    if (taken.ok) await taken.value();
  });

  test("a holder that is killed does not stop the next take", async () => {
    const dir = tempDir("devd-slot-lock-");
    const ready = join(dir, "ready");
    const script = `import { hostSlotLock } from ${JSON.stringify(join(REPO_ROOT, "src/core/slot-ports.ts"))};
import { FakeClock } from ${JSON.stringify(join(REPO_ROOT, "src/core/clock.ts"))};
import { writeFileSync } from "node:fs";
const r = await hostSlotLock({ clock: new FakeClock(0), env: ${JSON.stringify(NO_FLOCK)} })(${JSON.stringify(dir)});
if (!r.ok) process.exit(3);
writeFileSync(${JSON.stringify(ready)}, "x");
await new Promise(() => {});`;
    const holder = execHeld({
      cmd: process.execPath,
      args: ["-e", script],
      env: childEnv(dir),
      purpose: "test: a child that holds the box slot lock",
      timeoutMs: HOLDER_LIFETIME_MS,
    });
    try {
      await waitForFile(ready, WAIT_MS);
      // While the holder lives, a take is refused.
      const busy = await lockWith()(dir);
      expect(busy.ok).toBe(false);
      await holder.cancel();
      const next = await lockWith()(dir);
      expect(next.ok).toBe(true);
      if (next.ok) await next.value();
    } finally {
      await holder.cancel();
    }
  });

  test("a second take gets box slot lock busy while a live process holds the lock", async () => {
    const dir = tempDir("devd-slot-lock-");
    const first = await lockWith()(dir);
    expect(first.ok).toBe(true);
    const second = await lockWith()(dir);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toContain("box slot lock busy");
    if (first.ok) await first.value();
    const third = await lockWith()(dir);
    expect(third.ok).toBe(true);
    if (third.ok) await third.value();
  });

  test("a box directory that does not exist gives an error result", async () => {
    const dir = join(tempDir("devd-slot-lock-"), "missing");
    const taken = await lockWith()(dir);
    expect(taken.ok).toBe(false);
  });
});
