import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { timed } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

describe("an outside call names the step that made it", () => {
  test("each call reports its label, its time and the innermost step", async () => {
    const clock = new FakeClock(1_000);
    const calls = new TickCalls(clock);
    const seen: { label: string; ms: number; step: string }[] = [];
    calls.onCall = (c) => seen.push(c);
    const ctx = { life: { clock }, calls };
    await timed(ctx, "rules", "p1", () =>
      timed(ctx, "wakeWaitingEngineers", "p1", async () => {
        await calls.call("runner.pane", async () => clock.advance(300));
        await calls.call("worker.verifyLive w1", async () => clock.advance(200));
      }),
    );
    await calls.call("after", async () => clock.advance(1));
    expect(seen).toEqual([
      { label: "runner.pane", ms: 300, step: "wakeWaitingEngineers" },
      { label: "worker.verifyLive w1", ms: 200, step: "wakeWaitingEngineers" },
      { label: "after", ms: 1, step: "" },
    ]);
  });
});

describe("devd tick logs one line for the pass", () => {
  test("the pass line holds the total and the three slowest steps", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const config: Config = {
      claude_model: "m",
      machines: {},
      projects: { p1: { repo: "/r/o/one" } },
    };
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    const deps: CliDeps = {
      clock: new FakeClock(100 * 24 * 60 * 60_000),
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: (c) => (c === "claude" ? "/bin/claude" : null),
      probe: fakeProbe(),
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: () => {
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    await main(["tick"], deps);
    const log = readFileSync(join(home, ".devd", "devd.log"), "utf8").split("\n");
    const phases = log.filter((l) => l.includes('"tick_phase"')).map((l) => JSON.parse(l));
    const passes = log.filter((l) => l.includes('"tick_pass"')).map((l) => JSON.parse(l));
    // Each rule step of wake waiting Engineers has its own timing line, and the pass has one line.
    expect(phases.some((p) => p.phase === "wakeWaitingEngineers" && p.project === "p1")).toBe(true);
    expect(passes).toHaveLength(1);
    const line = passes[0];
    expect(line.total_ms).toBeGreaterThanOrEqual(0);
    expect(line.top.length).toBeGreaterThan(0);
    // The store methods that took the most time of the pass, slowest first.
    expect(line.store_top.length).toBeLessThanOrEqual(3);
    const storeMs: number[] = line.store_top.map((m: { total_ms: number }) => m.total_ms);
    expect(storeMs).toEqual([...storeMs].sort((a, b) => b - a));
    expect(line.top.length).toBeLessThanOrEqual(3);
    const ms: number[] = line.top.map((t: { duration_ms: number }) => t.duration_ms);
    expect(ms).toEqual([...ms].sort((a, b) => b - a));
    // A container step is the sum of its parts and never names the cause.
    for (const t of line.top) expect(["project", "rules"]).not.toContain(t.step.split("/").at(-1));
  });
});
