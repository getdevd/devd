import { expect, test } from "bun:test";
import { specPrompt } from "../../../src/cli/review-spec.ts";

const prompt = () =>
  specPrompt(
    "## Acceptance criteria\n\nC1 | kind: unit | assert: covers: 1 a test.\n",
    undefined,
    null,
    [],
  );

test("a post-deploy criterion is a check that the verifier runs itself", () => {
  const p = prompt();
  expect(p).toContain(
    "criterion is a check that the verifier runs itself with the access of its phase",
  );
  expect(p).toContain("that the EM, a TL, an Engineer or the owner makes after the landing");
  expect(p).toContain(
    "names who must act (the EM, a TL, an Engineer, the owner or a person) and the command or access the verifier lacks",
  );
});

test("a step only a person can do is a need for the owner, not a criterion", () => {
  const p = prompt();
  expect(p).toContain(
    "a click, a tap or an approval that a person gives in a third-party screen or app",
  );
  expect(p).toContain("The card names such a step as a need for the owner");
  expect(p).not.toContain("manual or future observation to be executable now");
});

test("planner rule 5 says that the verifier runs the check", async () => {
  const text = await Bun.file("roles/planner.md").text();
  const rule = text.split("\n").find((l) => l.startsWith("5. "));
  expect(rule).toContain("the verifier runs it (not the EM)");
});
