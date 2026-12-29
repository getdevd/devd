import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");

test("devd metrics prints each machine with type, cpus and loads", async () => {
  const home = tempDir();
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  const base = { card: "A-1", outcome: "passed", error_code: null, tree: "t", cpus: 8 };
  s.appendEvent("verify.attempt", {
    ...base,
    attempt: 1,
    duration_ms: 2000,
    machine: "m1",
    machine_type: "c4d-standard-8",
    load_start: 1,
    load_peak: 3,
  });
  s.appendEvent("verify.attempt", {
    ...base,
    attempt: 2,
    duration_ms: 4000,
    machine: "m1",
    load_start: 2,
    load_peak: 5,
  });
  s.appendEvent("verify.attempt", {
    card: "A-1",
    attempt: 3,
    outcome: "passed",
    duration_ms: 1000,
    error_code: null,
  });
  s.close();
  const run = await exec({
    cmd: process.execPath,
    args: [MAIN, "metrics"],
    purpose: "test: devd metrics",
    // hygiene-allow real-deadline: metrics ends in well under a second; the deadline only cuts a hung child.
    timeoutMs: 10_000,
    cwd: home,
    env: childEnv(home),
  });
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain(
    "machine m1 (c4d-standard-8): 8 cpus, verify 2 attempts 6 s, mean start load 1.50, highest peak load 5.00",
  );
});
