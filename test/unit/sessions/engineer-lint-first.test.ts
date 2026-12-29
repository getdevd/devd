/** The Engineer runs lint and the targeted tests before stage1, and the full verify runs the full test itself. */
import { expect, test } from "bun:test";
import { rolePromptParts } from "../../../src/sessions/roles.ts";

const body = (rolePromptParts("engineer")["engineer.md"] ?? "").replace(/\s+/g, " ");
const sentences = body.split(/(?<=\.) /);

test("one supported stage1 run replaces manual lint, targeted tests and base copy", () => {
  expect(body).not.toContain("Before it, run `bash scripts/lint.sh`");
  const rules = sentences.filter((s) => s.includes("After you commit, run the first verify"));
  expect(rules.length).toBe(1);
  expect(rules[0]).toContain("which runs lint, the declared tests and the base check itself");
  expect(body).toContain("While you write the change, you may run focused lint and test runs");
  expect(rules[0]).toContain("After you commit");
  expect(body).not.toContain("so do not run them by hand first");
  expect(body).toContain(
    "run `bash scripts/lint.sh` or the named tests by hand to diagnose a failure it reports",
  );
  expect(body).toContain("A `no_behaviour` check runs no targeted or base tests");
  expect(body).toContain("with no uncommitted changes, on the committed change");
});

test("the full test script is not run by hand before the full verify", () => {
  expect(sentences.filter((s) => s.includes("run `bash scripts/test-run.sh` and fix"))).toEqual([]);
  const rules = sentences.filter((s) => s.includes("run `devd verify --full --card <card>`."));
  expect(rules.length).toBe(1);
  expect(rules[0]).toContain("From the worktree root with no uncommitted changes");
});
