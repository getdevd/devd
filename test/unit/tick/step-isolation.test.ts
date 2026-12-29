import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { Step } from "../../../src/tick/steps.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ALLOWED = ["answered", "settled", "sender-gone", "expired", "card-finished"];

/** The step runner, loaded on use so that a tree without it fails by assertion. */
async function runSteps(
  ctx: { store: Store; failed?: boolean },
  steps: readonly Step[],
): Promise<boolean> {
  const mod = await import("../../../src/tick/steps.ts").catch(() => null);
  expect(mod).not.toBeNull();
  return (await mod?.runSteps(ctx, steps)) ?? false;
}

function world() {
  const clock = new FakeClock(1_800_000_000_000);
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { clock, store: opened.value, raw: new Database(path) };
}

/** Four fake steps; the ones in `throwing` throw. Returns the steps and the run counts. */
function fakeSteps(throwing: readonly number[]) {
  const runs: number[] = [];
  const steps: Step[] = [1, 2, 3, 4].map((n) => ({
    name: `step${n}`,
    run: () => {
      runs.push(n);
      if (throwing.includes(n)) throw new Error(`boom ${n}`);
    },
  }));
  return { runs, steps };
}

describe("step isolation", () => {
  test("a step that throws skips only itself and the pass exits 0", async () => {
    const { store } = world();
    const { runs, steps } = fakeSteps([2]);
    const failed = await runSteps({ store }, steps);
    expect(failed).toBe(false);
    expect(runs).toEqual([1, 2, 3, 4]);
    const events = store.eventsOfKind("tick.step-failed");
    expect(events).toHaveLength(1);
    expect(events[0]?.data.step).toBe("step2");
    expect(events[0]?.data.error).toBe("boom 2");
    store.close();
  });

  test("when every step throws, the pass fails and one event names each step", async () => {
    const { store } = world();
    const { runs, steps } = fakeSteps([1, 2, 3, 4]);
    expect(await runSteps({ store }, steps)).toBe(true);
    expect(runs).toEqual([1, 2, 3, 4]);
    const names = store.eventsOfKind("tick.step-failed").map((e) => e.data.step);
    expect(names).toEqual(["step1", "step2", "step3", "step4"]);
    store.close();
  });
});

describe("close_reason is checked on write", () => {
  const ask = (raw: Database): number => {
    raw.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at, message_class)
       VALUES ('message', 'ops', 'em', 'x', 1, 1, 'owner-decision')`,
    );
    return Number(raw.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()?.id);
  };

  test("a free-text reason throws and the row is unchanged", () => {
    const { store, raw } = world();
    const close = (id: number, reason: string): unknown =>
      Reflect.apply(store.closeOwnerMessage, store, [id, reason]);
    const id = ask(raw);
    const before = JSON.stringify(store.getMessage(id));
    expect(() => close(id, "sandbox verifier retry")).toThrow();
    expect(JSON.stringify(store.getMessage(id))).toBe(before);
    expect(store.getMessage(id)?.close_reason ?? null).toBeNull();
    expect(store.getMessage(id)?.closed_at ?? null).toBeNull();
    store.close();
  });

  test("each allowed reason closes the row", () => {
    const { store, raw } = world();
    const close = (id: number, reason: string): unknown =>
      Reflect.apply(store.closeOwnerMessage, store, [id, reason]);
    for (const reason of ALLOWED) {
      const id = ask(raw);
      expect(typeof close(id, reason)).toBe("object");
      expect(String(store.getMessage(id)?.close_reason)).toBe(reason);
    }
    expect(ALLOWED).toHaveLength(5);
    store.close();
  });

  test("store.ts assigns close_reason in one function only", () => {
    const whole = readFileSync(join(import.meta.dir, "../../../src/core/store.ts"), "utf8");
    // The migrations, which run once at open, come before the class and are not writers.
    const src = whole.slice(whole.indexOf("export class Store"));
    const sets = src.match(/SET[^`"]*close_reason\s*=/g) ?? [];
    expect(sets).toHaveLength(1);
  });
});
