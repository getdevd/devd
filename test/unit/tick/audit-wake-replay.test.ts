/** The 9 Nov 2026 HQ replay: a retry loop of three failed verifies is sent first, once. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, retryLoops, runAudit } from "../../../src/tick/audit.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { alarmLines } from "../../helpers/alarm-messages.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const at = (h: number, m: number, s: number) => Date.UTC(2026, 10, 9, h, m, s);
const ENG = "00000000-0000-4000-8000-000000002270";
const TL = "00000000-0000-4000-8000-0000000000a1";
const OLD_ASKS = 10;

function world() {
  const clock = new FakeClock(at(12, 0, 0));
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  class PaneRunner extends StubRunner {
    override async pane() {
      return ok(`pane ${clock.now()}\n`);
    }
  }
  const sessions: [string, string, "tl" | "engineer", string | null][] = [
    [TL, "tl:devd", "tl", null],
    [ENG, "eng:MOX-2270", "engineer", "MOX-2270"],
  ];
  for (const [id, name, role, card] of sessions)
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: null,
      machine: "example-vm-2",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  // Old asks to the EM that were never sent: they come before the loop in the v0.9.39 order.
  for (let i = 0; i < OLD_ASKS; i++)
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:devd",
      to: "em",
      text: `q ${i}`,
      acked: true,
    });
  clock.advance(at(12, 46, 0) - clock.now());
  for (let i = 0; i < 3; i++)
    store.appendEvent("command.failed", {
      session: ENG,
      card: "MOX-2270",
      command: "verify",
      exit: 1,
      key: "MOX-2270|verify",
      line: "stage1 failed: same error line",
    });
  const told = alarmLines(() => store, "audit-");
  /** One pass at `when`. */
  const pass = async (when: number) => {
    clock.advance(when - clock.now());
    const ctx: AuditCtx = {
      store,
      config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
      life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
      tally: newTally(),
      failed: false,
      calls: new TickCalls(clock),
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const loops = retryLoops(store, store.runningSessions());
    await runAudit(ctx);
    return { loops, told: [...told] };
  };
  return { store, pass };
}

const KEY = `retry-loop:${ENG}:verify`;
const sentLoop = (told: string[]) => told.filter((t) => t.includes("retry-loop"));

describe("audit wake replay of the HQ retry loop", () => {
  test("each of the three passes detects the loop; the first sends it once and the others send none", async () => {
    const w = world();
    const times = [at(12, 47, 52), at(12, 54, 52), at(13, 1, 4)];
    const out = [];
    for (const when of times) out.push(await w.pass(when));
    for (const r of out) {
      expect(r.loops).toHaveLength(1);
      expect(r.loops[0]?.command).toBe("verify");
      expect(r.loops[0]?.session.session_id).toBe(ENG);
    }
    expect(out.map((r) => sentLoop(r.told).length)).toEqual([1, 1, 1]);
    expect(w.store.auditSent(KEY)?.sentAt).toBe(times[0]);
  });

  test("with older never-sent asks, the loop of a live session goes first", async () => {
    const w = world();
    const r = await w.pass(at(12, 47, 52));
    expect(r.told).toHaveLength(OLD_ASKS + 1);
    expect(r.told[0]).toContain("retry-loop");
    expect(r.told.slice(1).every((t) => t.includes("ask-unanswered"))).toBe(true);
    expect(w.store.auditSent(KEY)).not.toBeNull();
  });
});
