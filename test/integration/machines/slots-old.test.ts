import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import type { SlotPorts } from "../../../src/core/slot-ports.ts";
import { hostSlotPorts } from "../../../src/sessions/claude/slot-ports.ts";
import { createSlotLedger } from "../../../src/sessions/slots.ts";
import { execHeld, type Held, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock, waitForFile, withDeadline } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The old queue system's ledger functions, as a verbatim fixture. */
const OLD = join(REPO_ROOT, "test", "fixtures", "devd-box-slots.sh");

/** Longest wait for a file or for a child here. A lock wait is 30 s, so the longest chain
 * of one test is 30 + 8 + 8 s, and the manifest budget is 50 s. */
const WAIT_MS = 8_000;

/** Longest life of a flock holder child of the new ledger, and the grace before it is killed. */
/** The lock wait of the ledger, as the old script's `flock -w 30`. */
const LOCK_WAIT_MS = 30_000;
const HOLDER_LIFETIME_S = 20;
const HOLDER_GRACE_S = 2;

/**
 * The new ledger's flock lock, with its holder under `timeout -k`: the deadline starts at spawn
 * and covers the whole process tree. `stops` gets a handle that cancels and reaps the holder,
 * also while it still waits for the lock. A host without flock uses the same flock(2) lock of the ledger.
 */
function supervisedLock(
  fallback: SlotPorts["lock"],
  env: Record<string, string>,
  root: string,
  stops: Array<() => Promise<void>>,
): SlotPorts["lock"] {
  let count = 0;
  return async (dir) => {
    if ((env.DEVD_Q_MSG_NO_FLOCK ?? "") !== "") return fallback(dir);
    count += 1;
    const ready = join(root, `holder-${count}`);
    // hygiene-allow real-deadline: the holder is cancelled by its handle; the sleep only keeps the lock.
    const holder = execHeld({
      cmd: "timeout",
      args: [
        "-k",
        String(HOLDER_GRACE_S),
        String(HOLDER_LIFETIME_S),
        "flock",
        "-w",
        "30",
        join(dir, "slots.lock"),
        "sh",
        "-c",
        `touch "${ready}"; exec sleep ${HOLDER_LIFETIME_S}`,
      ],
      env,
      purpose: "test: the new ledger's flock holder",
      timeoutMs: (HOLDER_LIFETIME_S + HOLDER_GRACE_S) * 1000,
    });
    stops.push(holder.cancel);
    const lost = holder.done.then(() => {
      throw new Error("the flock holder ended before it held the lock");
    });
    try {
      await Promise.race([waitForFile(ready, LOCK_WAIT_MS), lost]);
    } catch (e) {
      await holder.cancel();
      return err(`box slot lock busy: ${e instanceof Error ? e.message : String(e)}`);
    }
    return ok(holder.cancel);
  };
}

function setup(extra: Record<string, string> = {}) {
  const root = tempDir("devd-slots-old-");
  const dir = join(root, "box");
  const env = childEnv(root, {
    DEVD_BOX_DIR: dir,
    DEVD_BOX_MAX_CHILDREN: "1",
    BEGIN: join(root, "begin"),
    TAKEN: join(root, "taken"),
    ...extra,
  });
  // Kills and reaps the holder of every lock the new ledger asked for.
  const stops: Array<() => Promise<void>> = [];
  const ledger = (beforePublish?: () => Promise<void>) => {
    const ports = hostSlotPorts({ clock: realClock, logger: new MemoryLogger(realClock), env });
    return createSlotLedger({
      env,
      ports: { ...ports, lock: supervisedLock(ports.lock, env, root, stops) },
      beforePublish,
    });
  };
  /** Ends every flock holder child of the new ledger, also one that still waits for its lock. */
  const endHolders = async () => {
    await Promise.allSettled(stops.map((stop) => stop()));
  };
  /**
   * The old script's take, in a bash that sources it; `then` runs after a good take. The
   * `flock` function marks BEGIN only after a non-blocking try found the lock held, right
   * before the real flock waits for it, so the test knows the old contender is contending.
   */
  const oldTake = (name: string, then = "") =>
    execHeld({
      cmd: "bash",
      args: [
        "-c",
        `. "$1"; flock() { command flock -n "\${@: -1}" && return 0; touch "$BEGIN"; command flock "$@"; }; devd_box_slot_take "$2"; rc=$?; echo "rc=$rc"; [ $rc -eq 0 ] && touch "$TAKEN"; ${then}`,
        "bash",
        OLD,
        name,
      ],
      env,
      purpose: "test: the old box slot take",
      timeoutMs: WAIT_MS,
    });
  const files = () => (existsSync(join(dir, "slots")) ? readdirSync(join(dir, "slots")) : []);
  return { root, dir, env, ledger, endHolders, oldTake, files };
}

describe("one ledger for the new and the old system", () => {
  test("new/old: the old take that begins while the new one is paused is refused with the winner's name", async () => {
    const s = setup();
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstTake = s
      .ledger(async () => {
        entered();
        await gate;
      })
      .take("eng:A-1", process.pid);
    let old: Held | undefined;
    let first: Awaited<typeof firstTake>;
    let out: Awaited<NonNullable<typeof old>["done"]>;
    try {
      // The new take is paused between its count and its publish, inside the lock.
      await withDeadline("the first take paused", inside, WAIT_MS);
      old = s.oldTake("other");
      // The old contender found the lock held; a take outside the lock would count 0.
      await waitForFile(s.env.BEGIN ?? "", WAIT_MS);
      release();
      first = await withDeadline("the first take", firstTake, WAIT_MS);
      out = await withDeadline("the old contender", old.done, WAIT_MS);
    } finally {
      // On every path: open the gate and cancel the old child, then wait for both contenders
      // under a deadline. The flock holder of the new take runs under `timeout -k` from its spawn,
      // and endHolders kills and reaps it, so no holder outlives this test.
      release();
      await old?.cancel();
      await s.endHolders();
      await withDeadline(
        "both contenders ended",
        Promise.allSettled([firstTake, old?.done]),
        WAIT_MS,
      );
    }
    expect(first.ok).toBe(true);
    expect(out.stdout.trim()).toBe("rc=13");
    expect(out.stderr.trim()).toBe("box full: 1/1: eng:A-1");
    expect(s.files()).toEqual([`eng:A-1.${process.pid}`]);
  });

  test("old/new: a slot the old script holds with a live pid refuses the new take", async () => {
    const s = setup();
    // hygiene-allow real-deadline: the held process is cancelled in finally; no test step waits for the sleep to end.
    const old = s.oldTake("other", "exec sleep 20");
    try {
      await waitForFile(s.env.TAKEN ?? "", WAIT_MS);
      const refused = await s.ledger().take("eng:A-1", process.pid);
      expect(refused).toEqual({
        ok: false,
        error: { kind: "full", detail: "box full: 1/1: other" },
      });
    } finally {
      await old.cancel();
    }
  });

  test("a slot the new take published, with a live pid on line 2, refuses the old script", async () => {
    const s = setup();
    const taken = await s.ledger().take("eng:A-1", process.pid);
    expect(taken.ok).toBe(true);
    const out = await s.oldTake("other").done;
    expect(out.stdout.trim()).toBe("rc=13");
    expect(out.stderr.trim()).toBe("box full: 1/1: eng:A-1");
  });
});
