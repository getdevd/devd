/** The audit sends a live-session finding first, then never-sent, then oldest; each is stored once. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { alarmLines } from "../../helpers/alarm-messages.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const LINE = "timeout after ### s";
const COMMANDS = ["review", "verify", "ship"];
const ASKS = 50;

function world(commands: string[], asks: number, still = false) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  class PaneRunner extends StubRunner {
    override async pane() {
      return ok(still ? "idle prompt\n" : `pane ${clock.now()}\n`);
    }
  }
  const sessions: [string, "tl" | "engineer"][] = [
    [TL, "tl"],
    [ENG, "engineer"],
  ];
  for (const [id, role] of sessions)
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : "eng:e1",
      role,
      card_id: role === "tl" ? null : "A-1",
      // An Engineer with no project keeps its findings as messages: a finding of a card with a
      // known project is a blocker and sends none.
      project: role === "tl" ? "p" : null,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  const askIds: number[] = [];
  for (let i = 0; i < asks; i++)
    askIds.push(
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "tl:p",
        to: "em",
        text: `q ${i}`,
        acked: true,
      }),
    );
  clock.advance(10 * MIN);
  for (const command of commands)
    for (let i = 0; i < 3; i++)
      store.appendEvent("command.failed", {
        session: ENG,
        card: "A-1",
        command,
        exit: 124,
        key: `A-1|${command}`,
        line: LINE,
      });
  const told = alarmLines(() => store, "audit-");
  /** One pass of the audit. */
  const pass = async () => {
    const ctx: AuditCtx = {
      store,
      config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
      life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
      tally: newTally(),
      failed: false,
      calls: new TickCalls(clock),
      tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    await runAudit(ctx);
  };
  return { store, clock, told, pass, askIds, key: (c: string) => `retry-loop:${ENG}:${c}` };
}

describe("audit order", () => {
  test("old never-sent asks and one live retry-loop: the first send is the retry-loop", async () => {
    const w = world(["verify"], ASKS);
    await w.pass();
    expect(w.told).toHaveLength(ASKS + 1);
    expect(w.told[0]).toContain("retry-loop");
    expect(w.told.slice(1).every((t) => t.includes("ask-unanswered"))).toBe(true);
    // The next pass sends none of them again.
    w.clock.advance(48 * HOUR);
    await w.pass();
    expect(w.told.filter((t) => t.includes("retry-loop"))).toHaveLength(1);
    expect(w.told.filter((t) => t.includes("ask-unanswered"))).toHaveLength(ASKS);
  });

  test("two still sessions send no stall line", async () => {
    const w = world([], 50, true);
    await w.pass();
    w.clock.advance(11 * MIN);
    await w.pass();
    expect(w.told.filter((t) => t.includes("stall"))).toEqual([]);
  });

  test("same kind: never-sent first, then the oldest sentAt", async () => {
    const w = world(COMMANDS, 0);
    w.store.saveAuditSent(w.key("review"), "old", START - 1 * HOUR);
    w.store.saveAuditSent(w.key("verify"), "old", START - 3 * HOUR);
    await w.pass();
    expect(w.told.map((t) => COMMANDS.find((c) => t.includes(`${c} failed`)))).toEqual([
      "ship",
      "verify",
      "review",
    ]);
  });
});
