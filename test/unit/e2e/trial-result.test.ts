import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Evidence } from "../../../scripts/e2e/checks.ts";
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
const trial = {
  run_id: "11111111-1111-4111-8111-111111111111",
  home: "/h",
  work: "/w",
  fixture: { repo: "a/b", tag: "v1", sha: SHA },
  phase1: { exit: 0, seconds: 1, log_path: "/l1" },
  phase2: null,
};

function good(): Evidence {
  return {
    run_id: "r1",
    card_done: true,
    commit: "abc",
    pmv: { verdict: "PASS", commit: "abc", waived: false, open_failures: 0 },
    hidden_on_commit: true,
    hidden_on_base: false,
    session_linked: true,
    verify_linked: true,
    review_linked: true,
    by_bootstrap: false,
    comment_only: false,
  };
}

function setup() {
  const root = tempDir("res-");
  const reportPath = join(root, "report.json");
  const order: string[] = [];
  const run: Run = async (argv) => {
    const ok = { exit: 0, stdout: "", stderr: "", seconds: 3 };
    if (argv[0] === "git" && argv[1] === "rev-parse") return { ...ok, stdout: `${SHA}\n` };
    if (argv.includes("bun")) order.push("check");
    return ok;
  };
  const base = {
    manifest,
    root,
    prompt: "p",
    limit_s: 5,
    check: "/abs/check.ts",
    provenance: { binary_sha256: "a", installer_sha256: "a", plugin_sha256: "a", machine: "m" },
    reportPath,
  };
  return { run, order, reportPath, base };
}

const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));

describe("writeReport result", () => {
  test("with no result the bytes equal the golden report file", () => {
    const path = join(tempDir("wr-"), "g.json");
    writeReport(trial, path);
    const golden = readFileSync(join(import.meta.dir, "trial-report.golden.json"), "utf8");
    expect(readFileSync(path, "utf8")).toBe(golden);
  });

  test("a result is written under the result key; other keys unchanged", () => {
    const dir = tempDir("wr-");
    const plain = join(dir, "a.json");
    const withRes = join(dir, "b.json");
    const result = { pass: false, checks: [{ name: "x", ok: false, evidence: "x=1" }] };
    writeReport(trial, plain);
    writeReport(trial, withRes, undefined, result);
    const { result: got, ...rest } = read(withRes);
    expect(got).toEqual(result);
    expect(rest).toEqual(read(plain));
    expect("result" in read(plain)).toBe(false);
  });
});

describe("runTrial collect", () => {
  test("a good evidence gives pass true and twelve checks", async () => {
    const { run, reportPath, base } = setup();
    await runTrial({ ...base, collect: async () => good() }, run);
    const r = read(reportPath).result;
    expect(r).toBeDefined();
    expect(r.pass).toBe(true);
    expect(r.checks).toHaveLength(12);
  });

  test("an open pmv failure fails pmv_no_open_failures", async () => {
    const { run, reportPath, base } = setup();
    const e = good();
    e.pmv.open_failures = 1;
    await runTrial({ ...base, collect: async () => e }, run);
    const r = read(reportPath).result;
    expect(r).toBeDefined();
    expect(r.pass).toBe(false);
    const c = r.checks.find((x: { name: string }) => x.name === "pmv_no_open_failures");
    expect(c.ok).toBe(false);
  });

  test("collect runs once, with trial and check, after the check and before the report", async () => {
    const { run, order, reportPath, base } = setup();
    const calls: unknown[][] = [];
    const res = await runTrial(
      {
        ...base,
        collect: async (...args) => {
          order.push("collect");
          calls.push(args);
          expect(existsSync(reportPath)).toBe(false);
          return good();
        },
      },
      run,
    );
    expect(order).toEqual(["check", "collect"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toEqual(res.trial);
    expect(calls[0]?.[1]).toEqual({ exit: 0, seconds: 3 });
  });

  test("a throwing collect writes a failed result and rejects", async () => {
    const { run, reportPath, base } = setup();
    const err = new Error("collector broke");
    await expect(
      runTrial(
        {
          ...base,
          collect: async () => {
            throw err;
          },
        },
        run,
      ),
    ).rejects.toBe(err);
    expect(read(reportPath).result).toEqual({ pass: false, checks: [] });
  });

  test("no collect writes no result key", async () => {
    const { run, reportPath, base } = setup();
    await runTrial(base, run);
    expect("result" in read(reportPath)).toBe(false);
  });
});
