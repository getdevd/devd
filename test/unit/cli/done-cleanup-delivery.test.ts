/**
 * The production deliveries of a done: HQ's `hq-store recordOutcome` hands the unit stop to a
 * detached `devd done-cleanup`, and that command stops the unit once the caller had its grace.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type {
  SessionError,
  SessionRef,
  SessionStatus,
  StopOutcome,
} from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "00000000-0000-4000-8000-0000000000aa";

/** A unit that is active until its stop; every detach and stop is recorded. */
class Unit extends StubRunner {
  active = true;
  readonly calls: string[] = [];
  override async status(_s: SessionRef) {
    this.calls.push("status");
    return ok<SessionStatus>(this.active ? "running" : "stopped");
  }
  override async stop(s: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.calls.push(`stop ${s.handle}`);
    this.active = false;
    return ok("stopped");
  }
  override async detach(argv: readonly string[]) {
    this.detached.push(argv);
    return ok(undefined);
  }
}

function setup() {
  const clock = new FakeClock(1_000_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: `devd-session-${SID}`,
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  const unit = new Unit();
  const run = async (argv: readonly string[]) => {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: SID },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => unit,
      codeHost: () => {
        throw new Error("no code host");
      },
      git: () => async () => err("no git"),
      readStdin: async () => "",
    };
    return { code: await main(argv, deps), out, err: errText };
  };
  const outcome = (form: "done" | "blocked", id: string) =>
    JSON.stringify({
      outcome_id: id,
      card: "A-1",
      session_id: SID,
      attempt: 0,
      form,
      reason: form,
      data: { card: "A-1", session: SID },
    });
  return { clock, store, unit, run, outcome };
}

describe("the done deliveries", () => {
  test("a done outcome recorded on HQ hands the unit stop to a detached done-cleanup, and a repeat does again", async () => {
    const t = setup();
    const first = await t.run(["hq-store", "recordOutcome", t.outcome("done", "o1")]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.out)).toMatchObject({ ok: true });
    expect(t.unit.detached).toEqual([["done-cleanup", SID]]);
    // A repeat of the outcome hands off again, so a redelivery after a failed stop retries.
    await t.run(["hq-store", "recordOutcome", t.outcome("done", "o1")]);
    expect(t.unit.detached).toHaveLength(2);
    // The unit is not stopped by the call itself: its caller may be that unit.
    expect(t.unit.calls).toEqual([]);
  });

  test("a blocked outcome hands nothing off", async () => {
    const t = setup();
    await t.run(["hq-store", "recordOutcome", t.outcome("blocked", "o2")]);
    expect(t.unit.detached).toEqual([]);
  });

  test("done-cleanup waits out the grace, then stops the exact unit once", async () => {
    const t = setup();
    await t.run(["hq-store", "recordOutcome", t.outcome("done", "o1")]);
    const before = t.clock.now();
    const res = await t.run(["done-cleanup", SID]);
    expect(res.code).toBe(0);
    expect(t.clock.now() - before).toBeGreaterThanOrEqual(30_000);
    expect(t.unit.calls.filter((c) => c.startsWith("stop"))).toEqual([`stop devd-session-${SID}`]);
    expect(t.store.eventsOfKind("session.done-unit-stopped")).toHaveLength(1);
    await t.run(["done-cleanup", SID]);
    expect(t.unit.calls.filter((c) => c.startsWith("stop"))).toHaveLength(1);
  });

  test("done-cleanup for a session that did not end as done stops nothing", async () => {
    const t = setup();
    const res = await t.run(["done-cleanup", SID]);
    expect(res.code).toBe(0);
    expect(t.unit.calls).toEqual([]);
  });
});
