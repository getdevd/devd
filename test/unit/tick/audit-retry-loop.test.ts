/** The retry-loop audit check: one Engineer session re-runs a gate command to the same failure. */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { AuditCtx } from "../../../src/tick/audit.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { alarmLines } from "../../helpers/alarm-messages.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const ENG = "00000000-0000-4000-8000-0000000000e1";
const ENG2 = "00000000-0000-4000-8000-0000000000e2";
const TL = "00000000-0000-4000-8000-0000000000a1";
const L300 = "timeout after ### s";

async function audit() {
  const mod = await import("../../../src/tick/audit.ts").catch(() => null);
  expect(mod?.runAudit).toBeDefined();
  if (mod === null) throw new Error("no audit module");
  return mod;
}

function world() {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  class PaneRunner extends StubRunner {
    override async pane() {
      // A different pane each read, so no stall finding mixes in.
      return ok(`pane ${clock.now()}\n`);
    }
  }
  const sent = alarmLines(() => store, "audit-retry-loop");
  const ctx: AuditCtx = {
    store,
    config: Config.parse({ tick: { triage: { daily_cap: 0 } } }),
    life: { clock, runner: new PaneRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const session = (
    id: string,
    role: "engineer" | "tl",
    status: "running" | "gone" = "running",
    project: string | null = "p",
  ) =>
    store.insertSession({
      session_id: id,
      name: role === "tl" ? "tl:p" : `eng:${id.slice(-2)}`,
      role,
      card_id: role === "tl" ? null : "A-1",
      project,
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: tempDir(),
      status,
      started_at: clock.now(),
    });
  const fail = (line: string, session = ENG, command = "review") =>
    store.appendEvent("command.failed", {
      session,
      card: "A-1",
      command,
      exit: 124,
      key: `A-1|${command}`,
      line,
    });
  const good = (session = ENG, command = "review") =>
    store.appendEvent("command.ok", { session, card: "A-1", command, key: `A-1|${command}` });
  const pass = async () => {
    const { runAudit } = await audit();
    const found = await runAudit(ctx);
    return found.filter((f) => f.kind === "retry-loop");
  };
  return { store, clock, sent, session, fail, good, pass };
}

describe("retry-loop", () => {
  test("three failures with one line give one finding for the session, however old", async () => {
    const w = world();
    w.session(TL, "tl");
    w.session(ENG, "engineer");
    w.fail(L300);
    w.clock.advance(100 * HOUR);
    w.fail(L300);
    w.fail(L300);
    const found = await w.pass();
    expect(found).toHaveLength(1);
    expect(found[0]?.key).toBe(`retry-loop:${ENG}:review`);
    expect(found[0]?.owner).toBe("tl:p");
    expect(found[0]?.detail).toBe(`review failed 3 times in a row: ${L300}`);
    // The finding of a card of a known project is its blocker, with no message.
    expect(w.sent).toHaveLength(0);
    expect(w.store.listBlockers().map((b) => b.owner)).toEqual(["tl:p"]);
  });

  test("two failures, a success between, or a different line give none", async () => {
    const a = world();
    a.session(ENG, "engineer");
    a.fail(L300);
    a.fail(L300);
    expect(await a.pass()).toEqual([]);
    a.good();
    a.fail(L300);
    expect(await a.pass()).toEqual([]);
    const b = world();
    b.session(ENG, "engineer");
    b.fail(L300);
    b.fail("review gave no verdict");
    b.fail(L300);
    expect(await b.pass()).toEqual([]);
  });

  test("failures with no recorded reason are not the same failure", async () => {
    for (const command of ["review", "ship", "pmv"]) {
      const a = world();
      a.session(ENG, "engineer");
      for (let i = 0; i < 3; i++) a.fail("", ENG, command);
      expect(await a.pass()).toEqual([]);
      const b = world();
      b.session(ENG, "engineer");
      for (let i = 0; i < 3; i++)
        b.store.appendEvent("command.failed", {
          session: ENG,
          card: "A-1",
          command,
          exit: 1,
          key: `A-1|${command}`,
        });
      expect(await b.pass()).toEqual([]);
    }
  });

  test("a failure with no reason ends a streak", async () => {
    const w = world();
    w.session(TL, "tl");
    w.session(ENG, "engineer");
    w.fail(L300);
    w.fail(L300);
    w.fail("");
    const first = w.fail(L300);
    w.fail(L300);
    expect(await w.pass()).toEqual([]);
    w.fail(L300);
    const found = await w.pass();
    expect(found).toHaveLength(1);
    expect(found[0]?.detail).toBe(`review failed 3 times in a row: ${L300}`);
    expect(found[0]?.state).toBe(String(first));
  });

  test("failures split across two sessions, or from a stopped session, give none", async () => {
    const a = world();
    a.session(ENG, "engineer");
    a.fail(L300);
    a.fail(L300, ENG2);
    a.fail(L300);
    expect(await a.pass()).toEqual([]);
    const b = world();
    b.session(ENG, "engineer", "gone");
    b.session(ENG2, "engineer");
    b.fail(L300);
    b.fail(L300);
    b.fail(L300);
    expect(await b.pass()).toEqual([]);
  });

  test("a fourth failure sends no second wake, at any age", async () => {
    const w = world();
    w.session(ENG, "engineer", "running", null);
    for (let i = 0; i < 3; i++) w.fail(L300);
    await w.pass();
    expect(w.sent).toHaveLength(1);
    w.clock.advance(HOUR);
    await w.pass();
    w.fail(L300);
    w.clock.advance(HOUR);
    await w.pass();
    expect(w.sent).toHaveLength(1);
    w.clock.advance(48 * HOUR);
    await w.pass();
    expect(w.sent).toHaveLength(1);
  });

  test("a success clears it; three new failures send a wake at once, even between two passes", async () => {
    const w = world();
    w.session(ENG, "engineer", "running", null);
    for (let i = 0; i < 3; i++) w.fail(L300);
    await w.pass();
    expect(w.sent).toHaveLength(1);
    w.good();
    expect(await w.pass()).toEqual([]);
    for (let i = 0; i < 3; i++) w.fail(L300);
    await w.pass();
    expect(w.sent).toHaveLength(2);
    // The success and three failures all come between two passes.
    w.clock.advance(HOUR);
    w.good();
    for (let i = 0; i < 3; i++) w.fail(L300);
    await w.pass();
    expect(w.sent).toHaveLength(3);
  });
});
