import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDeadline } from "../../../src/core/deadline.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { ok } from "../../../src/core/result.ts";
import { world } from "../../helpers/tick-spawn-world.ts";

describe("automatic admission rereads", () => {
  test.each(["status", "policy.lock", "spawn.lock"])(
    "a changed %s during the final probe refuses reservation",
    async (kind) => {
      const t = await world();
      t.liveTl("p1");
      expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
      let probes = 0;
      Object.assign(t.h.runner, {
        probeLive: async () => {
          if (++probes === 2) {
            if (kind === "status")
              t.h.db((store) =>
                store.setSessionLive("10000000-0000-4000-8000-000000000001", "waiting-in-hook"),
              );
            else unlinkSync(join(t.h.repo.home, ".devd", "locks", kind));
          }
          return ok(true);
        },
      });
      expect((await t.tick()).code).toBe(0);
      expect(probes).toBe(2);
      expect(t.starts).toEqual([]);
      expect(t.reservations).toEqual([]);
      expect(t.rows().filter((row) => row.role === "engineer")).toEqual([]);
      expect(t.acts()).toEqual([]);
      expect(t.mutations()).toEqual([]);
    },
  );
  test("a changed card spec is skipped without stopping the project's next candidate", async () => {
    const t = await world();
    t.liveTl("p1");
    expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
    let attempts = 0;
    t.beforeSpawn(async () => {
      if (++attempts === 1) {
        t.h.tracker.descriptions.set(
          "A-1",
          "Changed text.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: Works.",
        );
      }
    });
    expect((await t.tick()).code).toBe(0);
    expect(t.starts).toEqual(["A-2"]);
    expect(t.reservations).toEqual(["A-2"]);
    expect(t.acts().map((event) => event.data.key)).toEqual(["spawn:A-2"]);
    expect(t.mutations().map((call) => call.id)).toEqual(["A-2"]);
  });
});

describe("automatic admission ordering through real nested spawn", () => {
  test.each(["global-disable", "project-disable", "tl-stop", "attempt-replacement"])(
    "%s after the initial probe prevents reservation",
    async (kind) => {
      const t = await world();
      t.liveTl("p1");
      expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
      t.beforeSpawn(async () => {
        if (kind === "global-disable") {
          expect((await t.set("tick.auto_spawn", "false")).code).toBe(0);
        } else if (kind === "project-disable") {
          expect((await t.set("--project", "p1", "tick.auto_spawn", "false")).code).toBe(0);
        } else if (kind === "tl-stop") {
          expect((await t.run(["stop", "tl:p1"], "em")).code).toBe(0);
        } else {
          expect((await t.run(["stop", "tl:p1"], "em")).code).toBe(0);
          const replaced = await t.manualRun(["spawn", "tl", "--project", "p1"], "em");
          expect(replaced.err).toBe("");
          expect(replaced.code).toBe(0);
          const replacement = t
            .rows()
            .find((row) => row.name === "tl:p1" && row.status === "running");
          expect(replacement?.session_id).not.toBe("10000000-0000-4000-8000-000000000001");
          expect(replacement?.status).toBe("running");
          const hash = t.h.db((store) => store.sessionSecretHash(replacement?.session_id ?? ""));
          expect(hash).toMatch(/^[a-f0-9]{64}$/);
          expect(hash).not.toBe("a".repeat(64));
        }
      });
      const result = await t.tick();
      expect(t.h.db((store) => store.eventsOfKind("tick.error"))).toEqual([]);
      expect(result.code).toBe(0);
      expect(t.spawnArgs).toHaveLength(1);
      expect(t.starts).toEqual([]);
      expect(t.reservations).toEqual([]);
      expect(t.rows().filter((row) => row.role === "engineer")).toEqual([]);
      expect(t.acts()).toEqual([]);
      expect(t.mutations()).toEqual([]);
      expect(t.h.runner.specs.map((spec) => spec.target)).toEqual(
        kind === "attempt-replacement" ? [{ role: "tl", project: "p1" }] : [],
      );
      expect(t.w.fake.specs).toEqual([]);
    },
  );
  test.each(["disable", "stop"])(
    "reservation before %s permits exactly its admitted start",
    async (kind) => {
      const t = await world();
      t.liveTl("p1");
      expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
      t.beforeStart(async () => {
        if (kind === "disable") expect((await t.set("tick.auto_spawn", "false")).code).toBe(0);
        else expect((await t.run(["stop", "tl:p1"], "em")).code).toBe(0);
      });
      expect((await t.tick()).code).toBe(0);
      expect(t.starts).toEqual(["A-1"]);
      expect(t.reservations).toEqual(["A-1"]);
      expect(t.acts().map((e) => e.data.key)).toEqual(["spawn:A-1"]);
      expect(t.mutations()).toHaveLength(1);
      expect(t.h.runner.specs).toEqual([]);
      expect(t.w.fake.specs.map((spec) => spec.target)).toEqual([
        { role: "engineer", card: LinearId.parse("A-1") },
      ]);
    },
  );
});

test("concurrent automatic admissions cannot take the same worker slot", async () => {
  const t = await world(true);
  t.liveTl("p1");
  let probes = 0;
  Object.assign(t.h.runner, {
    probeLive: async () => {
      probes++;
      return ok(true);
    },
  });
  const config = JSON.parse(readFileSync(t.path, "utf8"));
  config.machines.w1.slots = 1;
  writeFileSync(t.path, JSON.stringify(config));
  expect((await t.set("tick.auto_spawn", "true")).code).toBe(0);
  const callers = new AsyncLocalStorage<string>();
  const waiting = new Set<string>();
  const sleep = t.h.clock.sleep.bind(t.h.clock);
  let releaseLock: (() => void) | undefined;
  let releaseWait!: () => void;
  const bothWaiting = new Promise<void>((resolve) => {
    releaseWait = resolve;
  });
  let competing: ReturnType<typeof t.run> | undefined;
  t.beforeSpawn(async () => {
    const args = t.spawnArgs[0];
    if (!args) throw new Error("missing automatic spawn");
    const held = await acquireLock(
      join(t.h.repo.home, ".devd", "locks", "policy.lock"),
      { timeoutMs: 0 },
      { clock: t.h.clock },
    );
    if (!held.ok) throw new Error("could not hold admission policy lock");
    releaseLock = () => held.value.release();
    t.h.clock.sleep = async (ms) => {
      if (releaseLock) {
        expect(ms).toBe(100);
        const caller = callers.getStore();
        if (!caller) throw new Error("missing concurrent caller identity");
        waiting.add(caller);
        if (waiting.size === 2) {
          releaseLock();
          releaseLock = undefined;
          releaseWait();
        }
        await bothWaiting;
      }
      await sleep(ms);
    };
    competing = callers.run("competing", () =>
      t.run(args.map((arg) => (arg === "A-1" ? "A-2" : arg))),
    );
  });
  const pending = callers.run("tick", () => t.tick());
  try {
    const result = await startDeadline(10_000).within(pending);
    expect(result.done).toBe(true);
    if (!result.done) return;
    // The competing spawn took the slot: the refusal is this card's own skip, no error, and the pass goes on.
    expect(result.value.code).toBe(0);
    expect(waiting).toEqual(new Set(["tick", "competing"]));
    expect(competing).toBeDefined();
    expect((await startDeadline(10_000).within(Promise.resolve(competing))).done).toBe(true);
    expect(probes).toBe(3);
    expect(t.starts).toHaveLength(1);
    expect(t.reservations).toEqual(t.starts);
    expect(t.rows().filter((row) => row.role === "engineer")).toHaveLength(1);
    expect(t.h.runner.specs).toEqual([]);
    expect(t.w.fake.specs).toHaveLength(1);
  } finally {
    releaseLock?.();
    releaseLock = undefined;
    releaseWait();
    t.h.clock.sleep = sleep;
    t.h.clock.advance(150_001);
    await Promise.allSettled([pending, competing]);
  }
});
