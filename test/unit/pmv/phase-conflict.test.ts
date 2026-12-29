import { expect, test } from "bun:test";
import { withEnvironmentFindings } from "../../../src/cli/review-spec.ts";

const configured = { name: "staging", base_url: "https://example.test" };

test("a pre-merge criterion that needs an installed release fails through the phase table", () => {
  const text = `## Acceptance criteria
C1 | kind: unit | assert: covers: 8 exercise the public function.
C2 | kind: pre-merge | tools: installed-release | assert: Verify the installed version.`;
  const result = withEnvironmentFindings("VERDICT: PASS", text, undefined);
  expect(result).toContain("VERDICT: FAIL");
  expect(result).toContain("criterion 2 is tagged [pre-merge]");
  expect(result).toContain("installed");
  expect(result).toContain("post-deploy, e2e");
});

test("the same need in a post-deploy criterion fits; text about releases alone is not read", () => {
  const text = `## Acceptance criteria
C1 | kind: unit | assert: covers: 2 call the public spawnSession function in src/sessions/spawn.ts.
C2 | kind: pre-merge | assert: After release and installation, the changelog describes the release; a person judges the result.
C3 | kind: post-deploy | actor: verifier | host: hq | tools: installed-release | output: ~/evidence.txt | assert: Verify the installed version.`;
  expect(withEnvironmentFindings("VERDICT: PASS", text, configured)).toBe("VERDICT: PASS");
  const absent = withEnvironmentFindings("VERDICT: PASS", text, undefined);
  expect(absent).toContain("criterion 3 is tagged [post-deploy]");
  expect(absent).toContain("pmv_environment");
  expect(absent).not.toContain("which that phase lacks");
});
