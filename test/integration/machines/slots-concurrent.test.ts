import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { SlotPorts } from "../../../src/core/slot-ports.ts";
import { FakeSlotPorts } from "../../helpers/fake-slot-ports.ts";
import { withDeadline } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const LIVE = 999_999_992;

/** The longest one handshake or one take may take, on the real clock. */
const WAIT_MS = 5_000;

describe("concurrent admission", () => {
  test("two new takers at cap 1: exactly one wins, the loser gets the full text", async () => {
    // Loaded inside the test, so a base without the ledger fails by assertion.
    const mod = await import("../../../src/sessions/slots.ts").catch(() => null);
    expect(mod?.createSlotLedger).toBeDefined();
    if (mod === null) throw new Error("the slot ledger module is missing");
    const { createSlotLedger } = mod;
    const dir = tempDir("devd-slots-concurrent-");
    const fake = new FakeSlotPorts();
    fake.alive.add(LIVE);
    // A taker waiting for the lock gives up when the test aborts: the fake lock removes the
    // aborted waiter. Every acquisition is kept, so the cleanup can wait for each one.
    const abort = new AbortController();
    const acquisitions: Promise<unknown>[] = [];
    const ports: SlotPorts = {
      ...fake,
      lock: (lockDir: string) => {
        const acquired = fake.lock(lockDir, abort.signal);
        acquisitions.push(acquired);
        return acquired;
      },
    };
    const env = { DEVD_BOX_DIR: dir, HOME: join(dir, "home"), DEVD_BOX_MAX_CHILDREN: "1" };
    const ledger = (beforePublish?: () => Promise<void>) =>
      createSlotLedger({ env, ports, beforePublish });

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    type Take = ReturnType<ReturnType<typeof ledger>["take"]>;
    const firstTake = ledger(async () => {
      entered();
      await gate;
    }).take("eng:A-1", LIVE);
    let secondTake: Take | undefined;
    let one: Awaited<Take> | undefined;
    let two: Awaited<Take> | undefined;
    try {
      // The first taker is paused between its count and its publish, inside the lock.
      await withDeadline("the first take paused", inside, WAIT_MS);
      secondTake = ledger().take("eng:A-2", LIVE);
      await Promise.resolve();
      release();
      one = await withDeadline("the first take", firstTake, WAIT_MS);
      two = await withDeadline("the second take", secondTake, WAIT_MS);
    } finally {
      // On every path: open the gate, cancel every wait for the lock, and wait for both
      // takers and every lock acquisition, under a deadline.
      release();
      abort.abort();
      await withDeadline(
        "the takers ended",
        Promise.allSettled([firstTake, secondTake, ...acquisitions]),
        WAIT_MS,
      );
    }
    expect(one?.ok).toBe(true);
    expect(two).toEqual({ ok: false, error: { kind: "full", detail: "box full: 1/1: eng:A-1" } });
    const slots = join(dir, "slots");
    expect(existsSync(slots) ? readdirSync(slots) : []).toEqual([`eng:A-1.${process.pid}`]);
  });
});
