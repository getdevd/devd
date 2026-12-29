import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { currentCallScope } from "../../../src/core/call-scope.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import * as childProcess from "../../../src/core/run.ts";
import { childEnv } from "../../helpers/env.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { world } from "../../helpers/tick-spawn-world.ts";

describe("bounded automatic admission", () => {
  test.each(["policy.lock", "spawn.lock"])(
    "a held %s refuses within five seconds and releases acquired locks",
    async (name) => {
      const t = await world(true);
      t.liveTl("p1");
      t.remoteTl("p2");
      expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
      const dir = join(t.h.repo.home, ".devd", "locks");
      let release: (() => void) | undefined;
      let began = 0;
      t.beforeSpawn(async () => {
        if (t.spawnArgs.length !== 1) return;
        const held = await acquireLock(join(dir, name), { timeoutMs: 0 }, { clock: t.h.clock });
        if (!held.ok) throw new Error("could not hold admission lock");
        release = () => held.value.release();
        began = t.h.clock.now();
        t.afterSpawn(() => {
          if (t.spawnArgs.length !== 1) return;
          expect(t.h.clock.now() - began).toBe(5_000);
          release?.();
        });
      });
      try {
        expect((await t.tick()).code).toBe(0);
        expect(t.h.clock.now() - began).toBe(5_000);
        expect(t.starts).toEqual(["B-1"]);
        expect(t.reservations).toEqual(["B-1"]);
        expect(
          t
            .rows()
            .filter((row) => row.role === "engineer")
            .map((row) => row.card_id),
        ).toEqual(["B-1"]);
        expect(t.acts().map((event) => event.data.key)).toEqual(["spawn:B-1"]);
        expect(t.mutations().map((call) => call.id)).toEqual(["B-1"]);
      } finally {
        release?.();
      }
      // A policy update must be possible after refusal, including after session-lock contention.
      expect((await t.set("tick.auto_spawn", "false")).code).toBe(0);
    },
  );
  test("owned transport children are reaped before admission releases its locks", async () => {
    const t = await world(true);
    t.liveTl("p1");
    t.remoteTl("p2");
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    let probes = 0;
    let reaped = false;
    Object.assign(t.h.runner, {
      probeLive: async () => {
        if (++probes === 1) return ok(true);
        // The observer itself never replies; its actual child is still owned by run().
        const clock = new SupervisedClock();
        const child = childProcess.run(
          {
            cmd: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
            purpose: "test: admission transport cleanup",
            // hygiene-allow real-deadline: the supervised clock bounds this real disposable child.
            timeoutMs: 5_000,
            env: childEnv(t.h.repo.home),
          },
          {
            clock,
            logger: new MemoryLogger(clock),
          },
        );
        void child.catch(() => undefined);
        const owned = [...(currentCallScope()?.children ?? [])];
        expect(owned).toHaveLength(1);
        void Promise.allSettled(owned).then(() => {
          reaped = true;
        });
        queueMicrotask(() => t.h.clock.advance(5_000));
        return new Promise<ReturnType<typeof ok<boolean>>>(() => {});
      },
    });
    t.beforeStart(async () => {
      expect(reaped).toBe(true);
      const locked = await acquireLock(
        join(t.h.repo.home, ".devd", "locks", "spawn.lock"),
        { timeoutMs: 0 },
        { clock: t.h.clock },
      );
      expect(locked.ok).toBe(true);
      if (locked.ok) locked.value.release();
    });
    expect((await t.tick()).code).toBe(0);
    expect(reaped).toBe(true);
    expect(t.starts).toEqual(["B-1"]);
    expect(t.reservations).toEqual(["B-1"]);
    expect(t.rows().filter((row) => row.card_id === "A-1")).toEqual([]);
  });
  test.each([true, false])(
    "an observer that cooperates=%s cannot hold admission past its deadline",
    async (cooperates) => {
      const t = await world(true);
      t.liveTl("p1");
      t.remoteTl("p2");
      expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
      let count = 0;
      let cancelled = false;
      let settled = false;
      let late: (() => void) | undefined;
      Object.assign(t.h.runner, {
        probeLive: async (_ref: unknown, opts: { signal?: AbortSignal }) => {
          count++;
          if (count === 1) return ok(true);
          // Like run(), the transport joins the call scope even if it ignores its own options.
          expect(opts.signal).toBe(currentCallScope()?.signal);
          return new Promise<ReturnType<typeof ok<boolean>>>((resolve) => {
            if (cooperates)
              currentCallScope()?.signal.addEventListener(
                "abort",
                () => {
                  cancelled = true;
                  settled = true;
                  resolve(ok(true));
                },
                { once: true },
              );
            late = () => resolve(ok(true));
            queueMicrotask(() => t.h.clock.advance(5_001));
          });
        },
      });
      expect((await t.tick()).code).toBe(0);
      expect(cancelled).toBe(cooperates);
      expect(settled).toBe(cooperates);
      expect(t.starts).toEqual(["B-1"]);
      expect(t.reservations).toEqual(["B-1"]);
      late?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(t.rows().filter((row) => row.card_id === "A-1")).toEqual([]);
      expect(t.acts().map((event) => event.data.key)).toEqual(["spawn:B-1"]);
      expect(t.mutations().map((call) => call.id)).toEqual(["B-1"]);
      expect((await t.set("tick.auto_spawn", "false")).code).toBe(0);
    },
  );
});
