import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { sessionsCommand } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type {
  PaneReading,
  SessionError,
  SessionRef,
  SessionStatus,
} from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROWS = 12;
const WAIT_MS = 200;
const idOf = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
const idleOf = (n: number) => 10 + n;
const toolOf = (n: number) => n % 2 === 0;

/** A runner whose idle and activity calls each wait, count the reads in flight, and may fail. */
class SlowRunner extends StubRunner {
  inFlight = 0;
  peak = 0;
  waiting = 0;
  readonly clock: FakeClock;
  readonly failIdle: number | null;
  readonly failActivity: number | null;
  constructor(clock: FakeClock, failIdle: number | null, failActivity: number | null) {
    super();
    this.clock = clock;
    this.failIdle = failIdle;
    this.failActivity = failActivity;
  }
  private async read<T>(
    id: string,
    failing: number | null,
    value: (n: number) => T,
  ): Promise<Result<T, SessionError>> {
    const n = Number(id.slice(-2));
    this.inFlight++;
    this.peak = Math.max(this.peak, this.inFlight);
    this.waiting++;
    await new Promise<void>((resolve) => this.clock.timer(WAIT_MS, resolve));
    this.waiting--;
    this.inFlight--;
    if (n === failing) return err<SessionError>({ kind: "pane-failed", detail: `read ${n} broke` });
    return ok(value(n));
  }
  override async status(): Promise<Result<SessionStatus, SessionError>> {
    return ok("running");
  }
  override async idle(s?: SessionRef): Promise<Result<number | null, SessionError>> {
    return this.read(s?.sessionId ?? "", this.failIdle, idleOf);
  }
  override async activity(s?: SessionRef): Promise<Result<PaneReading, SessionError>> {
    return this.read(s?.sessionId ?? "", this.failActivity, (n) => ({
      quiet_s: 0,
      tool_running: toolOf(n),
    }));
  }
}

const Printed = z.object({
  sessions: z.array(
    z.looseObject({
      session_id: z.string(),
      idle_s: z.number().nullable().optional(),
      tool_running: z.boolean().nullable().optional(),
    }),
  ),
});

/** Runs the command; the runner's clock moves 200 ms each time every read is waiting. */
async function run(newRunner: (clock: FakeClock) => SlowRunner) {
  const readClock = new FakeClock(0);
  const runner = newRunner(readClock);
  const home = tempDir();
  const clock = new FakeClock(1_000_000);
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const store = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  for (let n = 1; n <= ROWS; n++)
    store.value.insertSession({
      session_id: idOf(n),
      name: `eng:C-${n}`,
      role: "engineer",
      card_id: `C-${n}`,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: `h${n}`,
      cwd: "/",
      status: "running",
      started_at: n,
    });
  store.value.close();
  const out: string[] = [];
  const errs: string[] = [];
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: (t) => out.push(t),
    err: (t) => errs.push(t),
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  let finished = false;
  const command = sessionsCommand(["--json"], deps).finally(() => {
    finished = true;
  });
  const pump = async (turns: number) => {
    for (let i = 0; i < turns && !finished; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (runner.waiting > 0 && runner.waiting === runner.inFlight) readClock.advance(WAIT_MS);
    }
  };
  await pump(10_000);
  const timedOut = !finished;
  // A command that is still running is settled here, so no read outlives the test.
  for (let i = 0; i < 1_000 && !finished; i++) {
    readClock.advance(WAIT_MS * 100);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (!finished) throw new Error("devd sessions did not end after its reads were settled");
  const code = await command;
  const wallMs = readClock.now();
  const printed = Printed.parse(JSON.parse(out.join(""))).sessions;
  return { code, wallMs, timedOut, printed, errs };
}

describe("devd sessions reads the live rows in parallel", () => {
  test("12 rows with 200 ms reads finish fast, in row order, at most 8 at once", async () => {
    let runner: SlowRunner | undefined;
    const { code, wallMs, timedOut, printed } = await run((c) => {
      runner = new SlowRunner(c, null, null);
      return runner;
    });
    expect(timedOut).toBe(false);
    expect(wallMs).toBeLessThan(1500);
    expect(code).toBe(0);
    expect(printed.map((r) => r.session_id)).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
      "00000000-0000-4000-8000-000000000005",
      "00000000-0000-4000-8000-000000000006",
      "00000000-0000-4000-8000-000000000007",
      "00000000-0000-4000-8000-000000000008",
      "00000000-0000-4000-8000-000000000009",
      "00000000-0000-4000-8000-000000000010",
      "00000000-0000-4000-8000-000000000011",
      "00000000-0000-4000-8000-000000000012",
    ]);
    expect(printed.map((r) => r.idle_s)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
    expect(printed.map((r) => r.tool_running)).toEqual([
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
    ]);
    expect(runner?.peak).toBeGreaterThan(1);
    expect(runner?.peak).toBeLessThanOrEqual(8);
  });

  test("a failed idle read warns once and the other 11 rows keep their idle times", async () => {
    const { printed, errs } = await run((c) => new SlowRunner(c, 5, null));
    expect(errs.filter((l) => l.includes("eng:C-5"))).toHaveLength(1);
    expect(errs.filter((l) => l.includes("read 5 broke"))).toHaveLength(1);
    expect(printed.map((r) => r.idle_s ?? null)).toEqual([
      11,
      12,
      13,
      14,
      null,
      16,
      17,
      18,
      19,
      20,
      21,
      22,
    ]);
  });

  test("a failed activity read warns once and the other 11 rows keep their tool values", async () => {
    const { printed, errs } = await run((c) => new SlowRunner(c, null, 7));
    expect(errs.filter((l) => l.includes("eng:C-7"))).toHaveLength(1);
    expect(errs.filter((l) => l.includes("read 7 broke"))).toHaveLength(1);
    expect(printed.map((r) => r.tool_running ?? null)).toEqual([
      false,
      true,
      false,
      true,
      false,
      true,
      null,
      true,
      false,
      true,
      false,
      true,
    ]);
  });
});
