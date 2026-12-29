import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { EscalationLevel } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const EM_OWNER: EscalationLevel[] = ["em", "owner"];
const BASE = { card: "A-1", key: "A-1:blocked", text: "A-1 is blocked: R" };
type Flag = typeof BASE & { levels?: EscalationLevel[]; waitMs?: number };

async function rig(to: EscalationLevel[] = ["tl", "em", "owner"]) {
  const mod = await import("../../../src/tick/escalate.ts").catch(() => null);
  expect(mod?.escalate).toBeDefined();
  if (!mod) throw new Error("escalate module missing");
  const { escalate } = mod;
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const name of ["tl:p", "em"])
    store.insertSession({
      session_id: `s-${name}`,
      name,
      role: name === "em" ? "em" : "tl",
      card_id: null,
      project: name === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
  const ctx = {
    store,
    tell: async (_argv: readonly string[], before?: () => void) => {
      before?.();
      return { exitCode: 0, stdout: "queued", stderr: "" };
    },
    escalation: { to, afterTicks: 3, noticesPerHour: 1000 },
    life: { clock },
    tally: { notices: 0 },
  };
  const pass = async (flag: Flag) => {
    await escalate("p", ctx, [flag], () => {});
    store.appendEvent("tick.run", { project: "p", flag_keys: [flag.key] });
  };
  const levels = (key = BASE.key) =>
    store
      .eventsOfKind("tick.notice")
      .filter((e) => e.data.key === key)
      .map((e) => e.data.level);
  return { store, clock, pass, levels };
}

describe("a flag's own levels and wait", () => {
  test("no levels and no waitMs: same ticks as the config", async () => {
    const r = await rig();
    await r.pass(BASE);
    expect(r.levels()).toEqual(["tl"]);
    for (let i = 0; i < 2; i++) await r.pass(BASE);
    expect(r.levels()).toEqual(["tl"]);
    await r.pass(BASE);
    expect(r.levels()).toEqual(["tl", "em"]);
    for (let i = 0; i < 2; i++) {
      await r.pass(BASE);
      expect(r.levels()).toEqual(["tl", "em"]);
    }
    await r.pass(BASE);
    expect(r.levels()).toEqual(["tl", "em", "owner"]);
  });

  test("own levels start at em while tl:p is up", async () => {
    const r = await rig();
    await r.pass({ ...BASE, levels: ["em", "owner"] });
    expect(r.levels()).toEqual(["em"]);
  });

  test("waitMs moves up at 60 minutes, not before", async () => {
    const r = await rig();
    const flag = { ...BASE, levels: EM_OWNER, waitMs: 60 * MIN };
    await r.pass(flag);
    r.clock.advance(59 * MIN);
    for (let i = 0; i < 10; i++) await r.pass(flag);
    expect(r.levels()).toEqual(["em"]);
    r.clock.advance(MIN);
    await r.pass(flag);
    expect(r.levels()).toEqual(["em", "owner"]);
    r.clock.advance(120 * MIN);
    await r.pass(flag);
    await r.pass(flag);
    expect(r.levels()).toEqual(["em", "owner"]);
  });

  test("waitMs ignores the tick count", async () => {
    const r = await rig();
    const flag = { ...BASE, levels: EM_OWNER, waitMs: 60 * MIN };
    await r.pass(flag);
    for (let i = 0; i < 3; i++) {
      r.clock.advance(MIN);
      await r.pass(flag);
    }
    expect(r.levels()).toEqual(["em"]);
  });

  test("a changed list never repeats a used level", async () => {
    const r = await rig();
    await r.pass(BASE);
    for (let i = 0; i < 3; i++) await r.pass({ ...BASE, levels: ["em", "owner"] });
    expect(r.levels()).toEqual(["tl", "em"]);
    for (let i = 0; i < 3; i++) await r.pass({ ...BASE, levels: ["em", "owner"] });
    expect(r.levels()).toEqual(["tl", "em", "owner"]);
    for (let i = 0; i < 5; i++) await r.pass({ ...BASE, levels: ["em", "owner"] });
    expect(r.levels()).toEqual(["tl", "em", "owner"]);
  });

  test("em down: flag goes to owner and em is reported", async () => {
    const r = await rig();
    r.store.recordSessionExit("s-em", null);
    await r.pass({ ...BASE, levels: ["em", "owner"] });
    expect(r.levels()).toEqual(["owner"]);
    const skipped = r.store.eventsOfKind("tick.level-skipped").map((e) => e.data.key);
    expect(skipped).toContain(`${BASE.key}:em`);
    const exits = r.store.eventsOfKind("session.exit").filter((e) => e.data.name === "em");
    const dkey = `down:em:${exits.length > 0 ? Math.max(...exits.map((e) => e.id)) : "none"}`;
    expect(skipped).toContain(dkey);
    const down = r.store.eventsOfKind("tick.notice").filter((e) => e.data.key === dkey);
    expect(down.map((e) => [e.data.level, e.data.text])).toEqual([
      ["owner", "devd tick: em is down"],
    ]);
  });

  test("the wait counts from the newest notice", async () => {
    const r = await rig();
    const flag = { ...BASE, waitMs: 60 * MIN };
    await r.pass(flag);
    expect(r.levels()).toEqual(["tl"]);
    r.clock.advance(60 * MIN);
    await r.pass(flag);
    expect(r.levels()).toEqual(["tl", "em"]);
    for (const m of [1, 29, 29]) {
      r.clock.advance(m * MIN);
      await r.pass(flag);
    }
    expect(r.levels()).toEqual(["tl", "em"]);
    r.clock.advance(1 * MIN);
    await r.pass(flag);
    expect(r.levels()).toEqual(["tl", "em", "owner"]);
  });
});
