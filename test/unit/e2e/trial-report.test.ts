import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Provenance } from "../../../scripts/e2e/provenance.ts";
import { writeReport } from "../../../scripts/e2e/trial.ts";
import { tempDir } from "../../helpers/tmp.ts";

const trial = {
  run_id: "11111111-1111-4111-8111-111111111111",
  home: "/h",
  work: "/w",
  fixture: { repo: "a/b", tag: "v1", sha: "f10dee89ced5956b73c1cdc416d6bc0fd54d63b7" },
  phase1: { exit: 0, seconds: 1, log_path: "/l1" },
  phase2: null,
};
const a = "a".repeat(64);
const prov: Provenance = {
  binary_sha256: a,
  installer_sha256: a,
  plugin_sha256: a,
  machine: "test-machine",
};

describe("writeReport provenance", () => {
  test("the report holds the provenance unchanged, under one extra key", () => {
    const path = join(tempDir("tr-"), "r.json");
    writeReport(trial, path, prov);
    const report = JSON.parse(readFileSync(path, "utf8"));
    expect(report.provenance).toEqual(prov);
    expect(Object.keys(report).sort()).toEqual(
      ["fixture", "home", "phase1", "phase2", "provenance", "run_id", "work"].sort(),
    );
    expect(Object.keys(report.provenance).sort()).toEqual(
      ["binary_sha256", "installer_sha256", "machine", "plugin_sha256"].sort(),
    );
  });

  test("a path inside $HOME/.devd is refused, with and without provenance", () => {
    const fakeHome = tempDir("tr-home-");
    // hygiene-allow machine-env: save the real $HOME.
    const saved = process.env.HOME;
    // hygiene-allow machine-env: the trial reads $HOME; the test sets a fake one.
    process.env.HOME = fakeHome;
    try {
      mkdirSync(join(fakeHome, ".devd"), { recursive: true });
      const path = join(fakeHome, ".devd", "r.json");
      const msg = "refused: report path is inside $HOME/.devd";
      expect(() => writeReport(trial, path)).toThrow(msg);
      expect(() => writeReport(trial, path, prov)).toThrow(msg);
      expect(existsSync(path)).toBe(false);
    } finally {
      // hygiene-allow machine-env: restore the real $HOME.
      process.env.HOME = saved;
    }
  });
});
