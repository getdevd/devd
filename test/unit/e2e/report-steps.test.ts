import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FixtureManifest, Run } from "../../../scripts/e2e/fixture.ts";
import { runTrial } from "../../../scripts/e2e/orchestrate.ts";
import { writeReport } from "../../../scripts/e2e/trial.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SHA = "f10dee89ced5956b73c1cdc416d6bc0fd54d63b7";
const manifest: FixtureManifest = {
  repo: "a/b",
  tag: "v1",
  sha: SHA,
  install: ["fx-install"],
  test: ["fx-test"],
  limit_s: 10,
};
const a = "a".repeat(64);
const provenance = { binary_sha256: a, installer_sha256: a, plugin_sha256: a, machine: "m" };
const trial = {
  run_id: "11111111-1111-4111-8111-111111111111",
  home: "/h",
  work: "/w",
  fixture: { repo: "a/b", tag: "v1", sha: SHA },
  phase1: { exit: 0, seconds: 1, log_path: "/l1" },
  phase2: null,
};

function setup(prompt: object, check: object) {
  const root = tempDir("steps-");
  const reportPath = join(root, "report.json");
  const run: Run = async (argv) => {
    const ok = { exit: 0, stdout: "", stderr: "", seconds: 1 };
    if (argv[0] === "git" && argv[1] === "rev-parse") return { ...ok, stdout: `${SHA}\n` };
    if (argv.includes("-p")) return { ...ok, ...prompt };
    if (argv.includes("bun")) return { ...ok, ...check };
    return ok;
  };
  const opts = {
    manifest,
    root,
    runId: "22222222-2222-4222-8222-222222222222",
    prompt: "SECRET-PROMPT-TEXT",
    limit_s: 33,
    check: "/abs/check.ts",
    provenance,
    reportPath,
  };
  return { run, opts, reportPath };
}

describe("report steps", () => {
  test("writeReport with steps adds prompt and check only", () => {
    const root = tempDir("steps-w-");
    const p1 = join(root, "a.json");
    const p2 = join(root, "b.json");
    const steps = {
      prompt: { exit: 1, seconds: 4, timed_out: false, tokens: null },
      check: { exit: 0, seconds: 2 },
    };
    writeReport(trial, p1, provenance);
    writeReport(trial, p2, provenance, undefined, steps);
    const base = JSON.parse(readFileSync(p1, "utf8"));
    const got = JSON.parse(readFileSync(p2, "utf8"));
    expect(got.prompt).toEqual(steps.prompt);
    expect(got.check).toEqual(steps.check);
    delete got.prompt;
    delete got.check;
    expect(got).toEqual(base);
    expect(base.prompt).toBeUndefined();
  });

  test("runTrial writes a time-out prompt and the check, no log path or text", async () => {
    const s = setup(
      { exit: 124, seconds: 33, timed_out: true, stdout: "SECRET-PROMPT-TEXT" },
      { exit: 3, seconds: 2 },
    );
    const r = await runTrial(s.opts, s.run);
    const text = readFileSync(s.reportPath, "utf8");
    const rep = JSON.parse(text);
    expect(rep.prompt).toEqual({
      exit: r.prompt.exit,
      seconds: r.prompt.seconds,
      timed_out: true,
      tokens: null,
    });
    expect(rep.prompt.timed_out).toBe(true);
    expect(rep.check).toEqual({ exit: 3, seconds: 2 });
    expect(text).not.toContain(r.prompt.log_path);
    expect(text).not.toContain("SECRET-PROMPT-TEXT");
    expect(r.check).toEqual({ exit: 3, seconds: 2 });
  });
});
