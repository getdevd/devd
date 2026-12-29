import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { WorkerCallError } from "../../../src/remote/worker.ts";
import { newTally, recordError, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const down = () => err<WorkerCallError>({ kind: "bad-reply", detail: "stub" });
const OK: CommandResult = { exitCode: 0, stdout: "", stderr: "" };

/** A pass state whose `pass(error)` runs one pass that writes that `tick.error`, or none for null. */
function world() {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const told: string[][] = [];
  const dir = tempDir();
  const real = opened.value;
  /** The event kinds the store refuses while set. */
  const refuse = new Set<string>();
  const store = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop !== "appendEvent") return value.bind(target);
      return (kind: string, data: never) => {
        if (refuse.has(kind)) throw new Error(`refused ${kind}`);
        return value.call(target, kind, data);
      };
    },
  });
  const none = async () => OK;
  const base = {
    config: { projects: {} },
    tracker: () => {
      throw new Error("never");
    },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    store,
    life: {
      store,
      clock,
      runner: new StubRunner(),
      lockDir: join(dir, "l"),
      rolesDir: join(dir, "r"),
    },
    version: "0",
    env: { HOME: dir },
    seams: {
      worker: {
        live: async () => down(),
        stopUnit: async () => down(),
      },
      scan: none,
      raiseCap: none,
      spawn: none,
    },
    escalation: { to: [], afterTicks: 3 },
    tell: async (argv: readonly string[]) => {
      told.push([...argv]);
      return OK;
    },
    resumed: { landed: false },
  };
  const pass = async (error: string | null, card = "A-1") => {
    const ctx: TickCtx = { ...base, tally: newTally(), failed: false };
    await tickProject("p", ctx, async () => {
      if (error !== null) recordError(ctx, "p", card, "row", error);
      return [];
    });
  };
  return { pass, told, refuse };
}

describe("the EM is told of a tick.error on 3 passes in a row", () => {
  test("two passes send nothing; the third sends one to the EM with the text and card", async () => {
    const { pass, told } = world();
    await pass("boom");
    await pass("boom");
    expect(told).toEqual([]);
    await pass("boom", "A-2");
    expect(told.length).toBe(1);
    expect(told[0]?.[0]).toBe("tell");
    expect(told[0]?.[1]).toBe("em");
    expect(told[0]?.[2]).toContain("boom");
    expect(told[0]?.[2]).toContain("A-2");
  });

  test("passes four to six with the same text send nothing more", async () => {
    const { pass, told } = world();
    for (let i = 0; i < 6; i++) await pass("boom");
    expect(told.length).toBe(1);
  });

  test("a clean pass resets the count, and the same text is told again after a new run of 3", async () => {
    const { pass, told } = world();
    for (let i = 0; i < 3; i++) await pass("boom");
    await pass(null);
    await pass("boom");
    await pass("boom");
    expect(told.length).toBe(1);
    await pass("boom");
    expect(told.length).toBe(2);
  });

  test("a changed text on pass 3 sends one message for the new text", async () => {
    const { pass, told } = world();
    await pass("one");
    await pass("one");
    await pass("two");
    expect(told.length).toBe(1);
    expect(told[0]?.[2]).toContain("two");
  });

  test("a pass whose tick.error the store refused does not count toward the run", async () => {
    const { pass, told, refuse } = world();
    await pass("boom");
    await pass("boom");
    refuse.add("tick.error");
    await pass("boom");
    refuse.clear();
    await pass("boom");
    await pass("boom");
    expect(told).toEqual([]);
    await pass("boom");
    expect(told.length).toBe(1);
  });

  test("a pass whose tick.run the store refused still counts toward the run", async () => {
    const { pass, told, refuse } = world();
    await pass("boom");
    await pass("boom");
    refuse.add("tick.run");
    await pass("boom");
    expect(told.length).toBe(1);
  });
});
