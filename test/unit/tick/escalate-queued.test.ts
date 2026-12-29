import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { EscalationLevel } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { emSteps, escalate } from "../../../src/tick/escalate.ts";
import { tempDir } from "../../helpers/tmp.ts";

const TEXT = "A-1 is blocked: R";
const FLAG = { card: "A-1", key: "A-1:blocked", text: TEXT };
const ADDRESS: Record<EscalationLevel, string> = { tl: "tl:p", em: "em", owner: "owner" };
const STOP = ["--class", "BLOCKED", "--owner-must-clear"];
const LEVELS: EscalationLevel[] = ["tl", "em", "owner"];

async function rig(to: EscalationLevel[], exitCode = 0, stdout = "queued", noticesPerHour = 10) {
  const mod = await import("../../../src/tick/escalate.ts").catch(() => null);
  expect(mod?.escalate).toBeDefined();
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
  const told: string[][] = [];
  const errors: string[] = [];
  const ctx = {
    store,
    tell: async (argv: readonly string[], before?: () => void) => {
      before?.();
      told.push([...argv]);
      return { exitCode, stdout, stderr: exitCode === 0 ? "" : "boom" };
    },
    escalation: { to, afterTicks: 3, noticesPerHour },
    life: { clock },
    tally: { notices: 0 },
  };
  const passWithLimit = async (...flags: (typeof FLAG)[]) => {
    const calls = new TickCalls(clock);
    await escalate(
      "p",
      {
        ...ctx,
        tell: (argv, before) => calls.slow("tell", "", "tell", () => ctx.tell(argv, before)),
      },
      flags,
      (_c, e) => errors.push(String(e)),
    );
  };
  const pass = async (...flags: (typeof FLAG)[]) => {
    await escalate("p", ctx, flags, (_c, e) => errors.push(String(e)));
    store.appendEvent("tick.run", { project: "p", flag_keys: flags.map((f) => f.key) });
  };
  return { store, told, errors, pass, passWithLimit };
}

describe("tick notices are queued", () => {
  for (const level of LEVELS)
    for (const stdout of ["queued", "", "xyz"])
      test(`${level} with stdout ${JSON.stringify(stdout)}`, async () => {
        const r = await rig([level], 0, stdout);
        await r.pass(FLAG);
        // At level em the notice also carries the steps for a notice about a card.
        const sent = `devd tick: ${TEXT}${level === "em" ? emSteps("p", "A-1") : ""}`;
        expect(r.told).toEqual([
          ["tell", ADDRESS[level], sent, ...(level === "owner" ? STOP : [])],
        ]);
        expect(r.errors).toEqual([]);
        const notices = r.store.eventsOfKind("tick.notice").map((e) => e.data);
        expect(notices).toEqual([
          {
            project: "p",
            key: FLAG.key,
            level,
            card: "A-1",
            to: ADDRESS[level],
            text: sent,
          },
        ]);
        await r.pass(FLAG);
        expect(r.told.length).toBe(1);
        expect(r.store.eventsOfKind("tick.notice").length).toBe(1);
      });

  test("a notice deferred by the tell limit is delivered on the next pass", async () => {
    const r = await rig(["tl"], 0, "queued", 100);
    const flags = Array.from({ length: 7 }, (_, i) => ({
      card: `A-${i}`,
      key: `A-${i}:blocked`,
      text: `A-${i} is blocked: R`,
    }));
    await r.passWithLimit(...flags);
    expect(r.told).toHaveLength(6);
    expect(r.store.eventsOfKind("tick.notice")).toHaveLength(6);
    await r.passWithLimit(...flags);
    expect(r.told).toHaveLength(7);
    expect(r.store.eventsOfKind("tick.notice")).toHaveLength(7);
    await r.passWithLimit(...flags);
    expect(r.told).toHaveLength(7);
  });

  test("with no TL session the down notice and the flag go to owner", async () => {
    const r = await rig(["tl", "owner"]);
    r.store.recordSessionExit("s-tl:p", null);
    await r.pass(FLAG);
    expect(r.told).toEqual([
      ["tell", "owner", "devd tick: tl:p is down", ...STOP],
      ["tell", "owner", `devd tick: ${TEXT}`, ...STOP],
    ]);
  });

  test("the notice cap holds: one tell to the TL, one cap tell to owner", async () => {
    const r = await rig(["tl"], 0, "queued", 1);
    await r.pass(FLAG, { card: "B-2", key: "B-2:blocked", text: "B-2 is blocked: R" });
    expect(r.told.length).toBe(2);
    expect(r.told[0]).toEqual(["tell", "tl:p", `devd tick: ${TEXT}`]);
    expect(r.told[1]).toEqual([
      "tell",
      "owner",
      "devd tick cap: p held notices: 1 sent in the last hour, cap 1",
      ...STOP,
    ]);
    expect(r.store.eventsOfKind("tick.notice-cap").length).toBe(1);
  });
});
