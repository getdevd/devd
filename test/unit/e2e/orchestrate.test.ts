import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FixtureManifest, Run, RunOpts, RunResult } from "../../../scripts/e2e/fixture.ts";
import type { Provenance } from "../../../scripts/e2e/provenance.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "f10dee89ced5956b73c1cdc416d6bc0fd54d63b7";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const manifest: FixtureManifest = {
  repo: "a/b",
  tag: "v1",
  sha: SHA,
  install: ["fx-install"],
  test: ["fx-test"],
  limit_s: 10,
};
const a = "a".repeat(64);
const provenance: Provenance = {
  binary_sha256: a,
  installer_sha256: a,
  plugin_sha256: a,
  machine: "m",
};

interface Call {
  argv: string[];
  opts: RunOpts | undefined;
  reportExisted: boolean;
}

function setup(
  over: { prompt?: Partial<RunResult>; check?: Partial<RunResult>; throwCheck?: boolean } = {},
) {
  const root = tempDir("orch-");
  const reportPath = join(root, "report.json");
  const calls: Call[] = [];
  const run: Run = async (argv, opts) => {
    calls.push({ argv, opts, reportExisted: existsSync(reportPath) });
    const ok = { exit: 0, stdout: "", stderr: "", seconds: 1 };
    if (argv[0] === "git" && argv[1] === "rev-parse") return { ...ok, stdout: `${SHA}\n` };
    if (argv.includes("-p")) return { ...ok, ...over.prompt };
    if (argv.includes("bun")) {
      if (over.throwCheck) throw new Error("check run broke");
      return { ...ok, ...over.check };
    }
    return ok;
  };
  const base = {
    manifest,
    root,
    runId: RUN_ID,
    prompt: "do it",
    limit_s: 33,
    check: "/abs/check.ts",
    provenance,
    reportPath,
  };
  return { run, calls, reportPath, base };
}

type RunTrial = typeof import("../../../scripts/e2e/orchestrate.ts").runTrial;

/** Load on demand so a base without the module fails by assertion. */
async function load(): Promise<RunTrial> {
  const mod = await import("../../../scripts/e2e/orchestrate.ts").catch(() => null);
  const fn = mod?.runTrial;
  expect(fn).toBeDefined();
  if (fn === undefined) throw new Error("runTrial is not exported");
  return fn;
}

describe("runTrial", () => {
  test("runs install, test, prompt, check in order, then writes the report", async () => {
    const runTrial = await load();
    const { run, calls, reportPath, base } = setup();
    const res = await runTrial(base, run);
    const names = calls.map((c) => c.argv.join(" "));
    const i = names.indexOf("fx-install");
    const t = names.findIndex((n) => n.endsWith("fx-test"));
    const p = calls.findIndex((c) => c.argv.includes("-p"));
    const c = calls.findIndex((c) => c.argv.includes("bun"));
    expect(i).toBeGreaterThan(-1);
    expect(i).toBeLessThan(t);
    expect(t).toBeLessThan(p);
    expect(p).toBeLessThan(c);
    expect(c).toBe(calls.length - 1);
    expect(calls[c]?.reportExisted).toBe(false);
    expect(JSON.parse(readFileSync(reportPath, "utf8")).provenance).toEqual(provenance);
    expect(res.trial.run_id).toBe(RUN_ID);
  });

  test("the check call has the exact argv, cwd and timeout", async () => {
    const runTrial = await load();
    const { run, calls, base } = setup();
    const { trial } = await runTrial(base, run);
    const call = calls.find((c) => c.argv.includes("bun"));
    expect(call?.argv).toEqual([
      "env",
      `RUN_ID=${RUN_ID}`,
      `WORK_DIR=${trial.work}`,
      "bun",
      "/abs/check.ts",
    ]);
    expect(call?.opts?.cwd).toBe(trial.work);
    expect(call?.opts?.timeout_s).toBe(60);
  });

  test("a timed-out prompt still runs the check and writes the report", async () => {
    const runTrial = await load();
    const { run, calls, reportPath, base } = setup({ prompt: { exit: 1, timed_out: true } });
    const res = await runTrial(base, run);
    expect(res.prompt.timed_out).toBe(true);
    expect(calls.some((c) => c.argv.includes("bun"))).toBe(true);
    expect(existsSync(reportPath)).toBe(true);
  });

  test("a startTrial throw rejects and runs nothing later", async () => {
    const runTrial = await load();
    const { run, calls, reportPath, base } = setup();
    await expect(runTrial({ ...base, runId: "nope" }, run)).rejects.toThrow("bad run id");
    expect(calls.some((c) => c.argv.includes("-p") || c.argv.includes("bun"))).toBe(false);
    expect(existsSync(reportPath)).toBe(false);
  });

  test("check.exit and check.seconds come from the check call", async () => {
    const runTrial = await load();
    for (const exit of [0, 1]) {
      const { run, base } = setup({ check: { exit, seconds: 7 } });
      const res = await runTrial(base, run);
      expect(res.check).toEqual({ exit, seconds: 7 });
    }
  });

  test("a throw on the check rejects with no report; a timeout is reported", async () => {
    const runTrial = await load();
    const bad = setup({ throwCheck: true });
    await expect(runTrial(bad.base, bad.run)).rejects.toThrow("check run broke");
    expect(existsSync(bad.reportPath)).toBe(false);
    const slow = setup({ check: { exit: 124, timed_out: true } });
    const res = await runTrial(slow.base, slow.run);
    expect(res.check.exit).toBe(124);
    expect(existsSync(slow.reportPath)).toBe(true);
  });

  test("limit_s and claude reach the prompt call", async () => {
    const runTrial = await load();
    const { run, calls, base } = setup();
    const { trial } = await runTrial({ ...base, claude: "my-claude" }, run);
    const call = calls.find((c) => c.argv.includes("-p"));
    expect(call?.opts?.timeout_s).toBe(33);
    expect(call?.argv).toEqual([
      "env",
      `HOME=${trial.home}`,
      "my-claude",
      "-p",
      "do it",
      "--output-format",
      "json",
    ]);
  });
});
