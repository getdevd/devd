/** A fixture audit pass makes the same calls, writes the same events and sends the same text as on the base. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { newTally } from "../../../src/tick/pass.ts";
import base from "../../fixtures/call-context/audit-pass.json";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";

const roles: [string, "tl" | "engineer"][] = [
  [TL, "tl"],
  [ENG, "engineer"],
];

test("the audit pass of the fixture matches the pass recorded on the base", async () => {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const panes: string[] = [];
  class PaneRunner extends StubRunner {
    override async pane(session?: SessionRef, lines?: number) {
      panes.push(`pane ${session?.sessionId ?? "-"} ${lines ?? "-"}`);
      return ok("idle prompt\n");
    }
  }
  for (const [id, role] of roles)
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : "eng:e1",
      role,
      card_id: role === "tl" ? null : "A-1",
      project: role === "tl" ? "p" : null,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  for (let i = 0; i < 3; i++)
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "tl:p",
      to: "em",
      text: `q ${i}`,
      acked: true,
    });
  clock.advance(10 * MIN);
  for (let i = 0; i < 3; i++)
    store.appendEvent("command.failed", {
      session: ENG,
      card: "A-1",
      command: "verify",
      exit: 124,
      key: "A-1|verify",
      line: "timeout after ### s",
    });
  const told: string[][] = [];
  const calls = new TickCalls(clock);
  const labels: string[] = [];
  calls.onCall = (c) => labels.push(c.label);
  const ctx: AuditCtx = {
    store,
    config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
    life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    calls,
    tell: async (...args: unknown[]) => {
      told.push(args.map(String));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  await runAudit(ctx);
  const seen = {
    labels,
    panes,
    told,
    events: store.listEvents().map((e) => e.kind),
  };
  expect(seen).toEqual(base);
});
