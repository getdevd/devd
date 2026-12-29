/** An audit line is high and comes from devd; a card held on purpose gets no line. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { recordPark } from "../../../src/tick/park.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { alarmTells } from "../../helpers/alarm-messages.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const TL = "00000000-0000-4000-8000-0000000000a1";
const CARDS = ["A-1", "A-2", "A-3"];

/** A TL, and one Engineer for each card that has failed `devd verify` 3 times: a retry-loop finding each. */
function world(decisions: string, opts: { loops?: boolean; pane?: (now: number) => string } = {}) {
  const { loops = true, pane = (now: number) => `pane ${now}\n` } = opts;
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "decisions.md"), decisions);
  const clock = new FakeClock(START);
  const opened = Store.open(join(home, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  class PaneRunner extends StubRunner {
    override async pane() {
      return ok(pane(clock.now()));
    }
  }
  const session = (id: string, name: string, role: "tl" | "engineer", card: string | null) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status: "running",
      started_at: clock.now(),
    });
  session(TL, "tl:p", "tl", null);
  CARDS.forEach((card, i) => {
    session(`00000000-0000-4000-8000-0000000000e${i}`, `eng:${card}`, "engineer", card);
  });
  clock.advance(10 * MIN);
  CARDS.forEach((card, i) => {
    for (let n = 0; n < (loops ? 3 : 0); n++)
      store.appendEvent("command.failed", {
        session: `00000000-0000-4000-8000-0000000000e${i}`,
        card,
        command: "verify",
        exit: 124,
        key: `${card}|verify`,
        line: "timeout after ### s",
      });
  });
  const told = alarmTells(store, "audit-");
  const ctx: AuditCtx = {
    store,
    env: { HOME: home },
    config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
    life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  return { store, ctx, told, clock };
}

const blockerLines = (w: ReturnType<typeof world>) => w.store.listBlockers().map((b) => b.detail);

describe("the audit lines", () => {
  test("are blockers of their cards and send no tell", async () => {
    const w = world("");
    await runAudit(w.ctx);
    // A finding of a card is the blocker of that card: no tell is sent for it.
    expect(w.told).toEqual([]);
    expect(blockerLines(w)).toHaveLength(3);
  });

  test("a card parked on purpose and a card named by an open decision get no line, a third does", async () => {
    const w = world(
      "- A-2 is held for the schema work (decision d-aaaaaaaa, added 2026-11-27)\n- Unrelated line\n",
    );
    recordPark(w.store, {
      card: "A-1",
      project: "p",
      reason: "owner holds it",
      by: "owner",
      until: null,
    });
    await runAudit(w.ctx);
    expect(blockerLines(w)).toHaveLength(1);
    expect(blockerLines(w)[0]).toContain("eng:A-3");
  });

  test("an expired decision does not hold its card", async () => {
    const w = world(
      "- A-2 is held (decision d-aaaaaaaa, added 2026-11-01, until 2026-11-02T00:00:00Z)\n",
    );
    await runAudit(w.ctx);
    expect(blockerLines(w)).toHaveLength(3);
  });

  test("a card whose id only starts with a decision's id is not held", async () => {
    const w = world("- A-22 is held (decision d-aaaaaaaa, added 2026-11-27)\n");
    await runAudit(w.ctx);
    expect(blockerLines(w)).toHaveLength(3);
  });
});

describe("the audit and the wake delay", () => {
  test("an unanswered ask of a parked card gets no line, one of another card does", async () => {
    const w = world("", { loops: false });
    recordPark(w.store, {
      card: "A-1",
      project: "p",
      reason: "owner holds it",
      by: "owner",
      until: null,
    });
    const ask = (card: string, text: string) =>
      w.store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: `eng:${card}`,
        to: "tl:p",
        text,
        card_id: card,
      });
    ask("A-1", "parked question");
    ask("A-3", "open question");
    w.clock.advance(6 * MIN);
    await runAudit(w.ctx);
    const lines = w.told.map((t) => String(t.argv[2]));
    expect(lines.some((l) => l.includes("parked question"))).toBe(false);
    expect(lines.some((l) => l.includes("open question"))).toBe(true);
  });

  const RULE = "─".repeat(40);
  const PROMPT = `⏺ Done.\n\n${RULE}\n❯ \n${RULE}\n  ? for shortcuts`;
  const stallLines = (w: ReturnType<typeof world>) =>
    blockerLines(w).filter((l) => l.includes("eng:A-3"));

  test("a low message that is not due is no unread work: an idle prompt raises no stall line", async () => {
    const w = world("", { loops: false, pane: () => PROMPT });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-3",
      text: "later",
      urgency: "low",
    });
    await runAudit(w.ctx);
    w.clock.advance(11 * MIN);
    await runAudit(w.ctx);
    expect(stallLines(w)).toEqual([]);
  });

  test("the same message once due is unread work and the stall line comes", async () => {
    const w = world("", { loops: false, pane: () => PROMPT });
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "eng:A-3",
      text: "later",
      urgency: "low",
    });
    await runAudit(w.ctx);
    w.clock.advance(31 * MIN);
    await runAudit(w.ctx);
    expect(stallLines(w).length).toBeGreaterThan(0);
  });
});
