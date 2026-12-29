import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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

describe("writeReport golden", () => {
  test("without the argument the bytes equal the golden file", () => {
    const path = join(tempDir("tr-"), "r.json");
    writeReport(trial, path);
    const golden = readFileSync(join(import.meta.dir, "trial-report.golden.json"));
    expect(readFileSync(path).equals(golden)).toBe(true);
  });
});
