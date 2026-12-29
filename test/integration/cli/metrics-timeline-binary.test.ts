import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { gateBinary } from "../../helpers/gate-binary.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const M = 60_000;
const E1 = "11111111-1111-4111-8111-111111111111";
const E2 = "22222222-2222-4222-8222-222222222222";
const TL = "33333333-3333-4333-8333-333333333333";
const EM = "44444444-4444-4444-8444-444444444444";

// Whole test: 5 s setup + four 10 s child limits + 5 s cleanup = 50 s.
// The manifest allows another 5 s for the test-process startup and runner cleanup.
test("compiled timeline joins retained UUID roles and recorded exits", async () => {
  const home = tempDir("timeline-binary-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ maxEngineers: 2 }));
  const now = realClock.now();
  const clock = new FakeClock(now - 70 * M);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const s = opened.value;
  const rows: [string, "engineer" | "tl" | "em"][] = [
    [E1, "engineer"],
    [E2, "engineer"],
    [TL, "tl"],
    [EM, "em"],
  ];
  for (const [id, role] of rows) {
    s.insertSession({
      session_id: id,
      name: id,
      role,
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: clock.now(),
    });
  }
  for (const id of [E1, TL, EM, "unmatched-id"]) s.appendEvent("session.active", { session: id });
  clock.advance(40 * M);
  s.appendEvent("card.moved", { card: "A-1", state: "ready" });
  clock.advance(2 * M);
  s.appendEvent("session.active", { session: E2 });
  clock.advance(2 * M);
  expect(s.recordSessionExit(E1, null)).toBe(true);
  clock.advance(M);
  expect(s.markSessionResumed(E1)).toBe(true);
  clock.advance(M);
  expect(s.recordSessionExit(E1, null)).toBe(true);
  clock.advance(M);
  s.appendEvent("session.idle", { session: E2 });
  clock.advance(3 * M);
  s.appendEvent("card.moved", { card: "A-1", state: "in_progress" });
  expect(s.getSession(E1)?.status).toBe("gone");
  s.close();
  const run = async (args: string[], target = home) => {
    const output = join(target, "timeline-output");
    const result = await exec({
      cmd: "bash",
      args: [
        "-c",
        'binary=$1; output=$2; shift 2; exec "$binary" metrics timeline --hours 1 "$@" > "$output"',
        "timeline",
        gateBinary(process.env),
        output,
        ...args,
      ],
      purpose: "test compiled timeline",
      // hygiene-allow real-deadline: a kill limit for a child that exits after reporting; fixture times use FakeClock, and no assertion waits for this limit.
      timeoutMs: 10_000,
      env: childEnv(target),
    });
    if (result.timedOut || result.exitCode !== 0)
      throw new Error(
        `timeline failed (exit ${result.exitCode}, timedOut ${result.timedOut}): ${result.stderr}`,
      );
    return { ...result, stdout: readFileSync(output, "utf8") };
  };
  const json = await run(["--json"]);
  if (json.exitCode !== 0) throw new Error(`timeline failed: ${json.stderr}`);
  expect(json.exitCode).toBe(0);
  const body = JSON.parse(json.stdout);
  expect(body.idle_slot_minutes).toBe(8);
  expect(body.coverage.complete_join).toBe(false);
  expect(body.coverage.unmatched_session_ids).toBe(1);
  for (const key of ["idle_slot_minutes", "landed_per_slot_day", "ready_wait_mean_s"])
    expect(typeof body[key]).toBe("number");
  const text = await run([]);
  expect(text.exitCode).toBe(0);
  expect(text.stdout).toContain("idle_slot_minutes: 8");
  expect(text.stdout).toContain("incomplete join");
  const control = Store.open(join(home, ".devd", "devd.db"), new FakeClock(now - 25 * M));
  if (!control.ok) throw new Error(control.error.kind);
  control.value.appendEvent("session.active", { session: E1 });
  control.value.close();
  const resumed = await run(["--json"]);
  expect(resumed.exitCode).toBe(0);
  expect(JSON.parse(resumed.stdout).idle_slot_minutes).toBe(7);
  const emptyHome = tempDir("timeline-no-wait-");
  const empty = await run(["--json"], emptyHome);
  expect(empty.exitCode).toBe(0);
  expect(JSON.parse(empty.stdout).idle_slot_minutes).toBe(0);
}, 50_000);
