import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Evidence } from "../../../scripts/e2e/checks.ts";
import type { FixtureManifest, Run } from "../../../scripts/e2e/fixture.ts";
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
const h = "a".repeat(64);
const provenance = { binary_sha256: h, installer_sha256: h, plugin_sha256: h, machine: "m1" };
const trial = {
  run_id: RUN_ID,
  home: "/h",
  work: "/w",
  fixture: { repo: "a/b", tag: "v1", sha: SHA },
  phase1: { exit: 0, seconds: 1, log_path: "/l1" },
  phase2: null,
};

function good(sessions?: string[]): Evidence {
  return {
    run_id: RUN_ID,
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
    ...(sessions === undefined ? {} : { sessions }),
  };
}

const run: Run = async (argv) => {
  const ok = { exit: 0, stdout: "", stderr: "", seconds: 1 };
  if (argv[0] === "git" && argv[1] === "rev-parse") return { ...ok, stdout: `${SHA}\n` };
  return ok;
};

async function trialReport(sessions?: string[]) {
  const mod = await import("../../../scripts/e2e/orchestrate.ts");
  const root = tempDir("sessions-run-");
  const reportPath = join(root, "report.json");
  await mod.runTrial(
    {
      manifest,
      root,
      runId: RUN_ID,
      prompt: "p",
      limit_s: 5,
      check: "/abs/check.ts",
      provenance,
      reportPath,
      collect: async () => good(sessions),
    },
    run,
  );
  return { root, reportPath, report: JSON.parse(readFileSync(reportPath, "utf8")) };
}

async function writer() {
  const mod = await import("../../../scripts/e2e/trial.ts");
  return mod.writeReport;
}

describe("report sessions", () => {
  test("evaluate gives the same verdict with and without sessions", async () => {
    const { evaluate } = await import("../../../scripts/e2e/checks.ts");
    expect(evaluate(good(["a", "b"]))).toEqual(evaluate(good()));
  });

  test("writeReport writes the given sessions in order", async () => {
    const write = await writer();
    const p = join(tempDir("sessions-w-"), "r.json");
    write(trial, p, provenance, undefined, undefined, ["b", "a"]);
    expect(JSON.parse(readFileSync(p, "utf8")).sessions).toEqual(["b", "a"]);
  });

  test("writeReport without sessions writes no sessions key", async () => {
    const write = await writer();
    const p = join(tempDir("sessions-n-"), "r.json");
    write(trial, p, provenance);
    expect("sessions" in JSON.parse(readFileSync(p, "utf8"))).toBe(false);
  });

  test("writeReport refuses an empty list or an empty id and keeps the old file", async () => {
    const write = await writer();
    const dir = tempDir("sessions-bad-");
    const fresh = join(dir, "fresh.json");
    const old = join(dir, "old.json");
    writeFileSync(old, "OLD");
    for (const bad of [[], ["a", ""]]) {
      expect(() => write(trial, fresh, provenance, undefined, undefined, bad)).toThrow();
      expect(() => write(trial, old, provenance, undefined, undefined, bad)).toThrow();
    }
    expect(existsSync(fresh)).toBe(false);
    expect(readFileSync(old, "utf8")).toBe("OLD");
  });

  test("runTrial copies the collector's sessions", async () => {
    expect((await trialReport(["a", "b"])).report.sessions).toEqual(["a", "b"]);
  });

  test('runTrial leaves the key out for none, [] or [""]', async () => {
    for (const s of [undefined, [], [""]]) {
      const { report } = await trialReport(s);
      expect(report.result.pass).toBe(true);
      expect("sessions" in report).toBe(false);
    }
  });

  test("a runTrial report cross-checks against the bundle by set", async () => {
    const { verifyReportAgainstBundle } = await import("../../../scripts/e2e/crosscheck.ts");
    const { writeBundle } = await import("../../../scripts/e2e/bundle.ts");
    const { root, reportPath } = await trialReport(["a", "b"]);
    const check = (ids: string[]) => {
      const dir = join(root, `bundle-${ids.join("")}`);
      writeBundle(dir, { machine: "m1", parts: { run: { run_id: RUN_ID }, session: { ids } } });
      return verifyReportAgainstBundle(
        reportPath,
        dir,
        "m1",
        { binary_sha256: h, installer_sha256: h, plugin_sha256: h },
        RUN_ID,
      );
    };
    expect(check(["b", "c", "a"])).toEqual({ ok: true });
    expect(check(["a", "c"])).toEqual({ ok: false, reason: "session mismatch" });
  });
});
