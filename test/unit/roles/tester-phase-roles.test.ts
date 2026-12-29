import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const read = (name: string): string => {
  try {
    return readFileSync(join(REPO_ROOT, "roles", name), "utf8").replace(/\s+/g, " ");
  } catch {
    return "";
  }
};

describe("the role texts of the Tester phase", () => {
  test("tester.md holds the criteria-only, assertion, test-files-only and commit rules", () => {
    const t = read("tester.md");
    expect(t).toContain("Read its success criteria only");
    expect(t).toContain("fails with an assertion message about the criterion");
    expect(t).toContain(
      "fails by a syntax, import or missing-file error, or that passes, is not done",
    );
    expect(t).toContain("Write test files only");
    expect(t).toContain("Commit the test files on the card branch");
  });

  test("engineer.md protects committed tests", () => {
    const e = read("engineer.md");
    expect(e).toContain("holds a commit of tests for this card");
    expect(e).toContain("declare those files in `fix_check.test_files`");
    expect(e).toContain(
      "Never edit, weaken, skip or delete the tests that the card branch already holds",
    );
  });

  test("tl.md holds the Tests-first rule with both spawn commands", () => {
    // The rule sits in the TL reference, which tl.md points to for a Tests-first card.
    const tl = `${read("tl.md")} ${read("tl-reference.md")}`;
    expect(read("tl.md")).toContain("`Tests-first: yes` card read roles/tl-reference.md");
    expect(tl).toContain("`Tests-first: yes`");
    expect(tl).toContain("devd spawn engineer --card <id> --project <p> --tester`");
    expect(tl).toContain("run `devd spawn engineer --card <id> --project <p>`");
  });
});
