import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadVerifierCases } from "../../../src/eval/verifier.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

const read = (f: string) => readFileSync(join(REPO_ROOT, f), "utf8");

describe("CANNOT_JUDGE role text", () => {
  test("the verifier role names the three situations and keeps FAIL for a failed check", () => {
    const text = read("roles/verifier.md").replace(/\s+/g, " ");
    expect(text).toContain("CANNOT_JUDGE");
    expect(text).toContain("is not deployed");
    expect(text).toContain("unable to run");
    expect(text).toContain("contradicts the card");
    expect(text).toContain("did not hold is still `FAIL`");
  });

  test("the team lead role names the three existing responses", () => {
    const text = read("roles/tl-reference.md");
    expect(text).toContain("the verifier could not check");
    expect(text).toContain("after the deploy finishes");
    expect(text).toContain("correct the criterion through spec review");
    expect(text).toContain("waive it by the rule above");
  });

  test("the eval set has a valid not-deployed case that expects CANNOT_JUDGE", () => {
    const loaded = loadVerifierCases(join(REPO_ROOT, "evals", "verifier", "cases"));
    if (!loaded.ok) throw new Error(loaded.error);
    const c = loaded.value.find((x) => x.name === "not-deployed");
    expect(c?.expect.verdict).toBe("CANNOT_JUDGE");
    expect(c?.expect.failed).toEqual([]);
    expect(c?.expect.ask_em).toBe(false);
  });
});
