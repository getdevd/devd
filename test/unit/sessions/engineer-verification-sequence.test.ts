/**
 * The Engineer role gives one verification sequence: targeted stage1, review, final full
 * verification, ship. This checks the rendered prompt text, not whether a model obeys it.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rolePromptParts } from "../../../src/sessions/roles.ts";
import { readCheck } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

const rendered = rolePromptParts("engineer")["engineer.md"] ?? "";
const flat = rendered.replace(/\s+/g, " ");

const STAGE1 = "`devd verify --card <card> --check .devd/check.json`";
const FULL = "`devd verify --full --card <card>`";
const REVIEW = "`devd review --card <card>`";
const TEST_RUN = "`bash scripts/test-run.sh`";

/** The text between two markers, which must both exist in order. */
function between(text: string, from: string, to: string): string {
  const a = text.indexOf(from);
  const b = text.indexOf(to, a + from.length);
  expect(a).toBeGreaterThanOrEqual(0);
  expect(b).toBeGreaterThan(a);
  return text.slice(a, b);
}

function sequence(text: string): void {
  const stage1Section = between(text, "Exit code 3 means", "5. Run `devd review");
  const repair = between(text, "While you repair", "After the last review PASS");
  const finalFull = between(text, "After the last review PASS", "If the full verification fails");
  const failedFull = between(text, "If the full verification fails", "Exit code 6 means");
  const ship = between(text, "6. Run `devd ship", "7. After `devd ship` prints `merged`");

  // Initial path: stage1, then review, then the final full verification, then ship.
  const order = [
    text.indexOf(`Run ${STAGE1}`),
    text.indexOf("5. Run `devd review"),
    text.indexOf("After the last review PASS"),
    text.indexOf(FULL),
    text.indexOf("6. Run `devd ship"),
  ];
  expect(order.every((i) => i >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);

  // The stage1 section names lint, targeted tests and the base proof, never the full suite.
  expect(stage1Section).toContain("targeted stage1 proof");
  expect(stage1Section).toContain("lint");
  expect(stage1Section).toContain("regression check against the base");
  expect(stage1Section).not.toContain("test-run.sh");
  expect(stage1Section).not.toContain("--full");

  // Full-suite runs appear only in the baseline measurement and the final full verification.
  const outside = text.replace(finalFull, "");
  const uses = outside.split("scripts/test-run.sh").length - 1;
  const allowed = outside.split("`scripts/test-run.sh --measure=5 <file>`").length - 1;
  expect(uses).toBe(allowed + 1); // the one other use is the sentence that forbids it
  expect(outside).toContain("Never run `bash scripts/test-run.sh` or `devd verify --full`");

  // Repair path: focused checks, a fresh stage1, then review again; stage1 is not forbidden.
  expect(repair).toContain("run focused checks");
  expect(repair).toContain("`bash scripts/lint.sh`");
  expect(repair).toContain("fresh stage1");
  expect(repair).toContain(STAGE1);
  expect(repair).toContain("`no-verify-pass`");
  expect(text).toContain(`Never run ${TEST_RUN} or \`devd verify --full\` between review rounds`);
  // No sentence of steps 5 and 6 may forbid or waive a verification, except the full-gate rule.
  const negation = /\b(do not|does not need|never|without|skip)\b/i;
  const forbidden = text
    .slice(text.indexOf("5. Run `devd review"), text.indexOf("7. After `devd ship`"))
    .split(/(?<=\.) /)
    .filter((x) => /verif|stage1/i.test(x) && negation.test(x))
    .filter(
      (x) =>
        !x.startsWith("Never run `bash scripts/test-run.sh` or `devd verify --full`") &&
        x !== "Never ship the old PASS against changed source.",
    );
  expect(forbidden).toEqual([]);
  expect(repair.indexOf("fresh stage1")).toBeLessThan(
    repair.indexOf("before the next `devd review`"),
  );

  // Final full verification runs once, on the reviewed tree, with no override of a gate.
  expect(finalFull).not.toContain("test-run.sh");
  expect(finalFull).toContain(FULL);
  expect(finalFull).toContain("`decisions.md`");
  expect(finalFull).toContain("Obey the gate ceiling");
  expect(text).toContain("never override, skip or waive a gate or a review");

  // A failed full verification that changes the tree needs stage1, review and full again.
  const steps = [
    "focused checks",
    "fresh stage1",
    STAGE1,
    "fresh accepted",
    REVIEW,
    FULL,
    "a PASS holds for the tree it saw",
    "unproven, not a PASS",
    "leave the code as it is",
  ].map((p) => failedFull.indexOf(p));
  expect(steps.every((i) => i >= 0)).toBe(true);
  expect(steps.slice(0, 6)).toEqual([...steps.slice(0, 6)].sort((a, b) => a - b));

  // Rebase path: the tool's own refusals decide, and a conflict reruns the whole chain.
  expect(ship).toContain("`refused no-review-pass`");
  expect(ship).toContain("`refused rebase-conflict`");
  expect(ship).toContain("`git rebase origin/<default_branch>`");
  expect(ship).toContain("`git rebase --abort`");
  const conflict = between(
    ship,
    "On `refused rebase-conflict`",
    "Why: a conflict changes the tree",
  );
  const chain = [
    "`git rebase --continue`",
    STAGE1.replace("`devd verify", "stage1 `devd verify"),
    REVIEW,
    FULL,
    "`devd ship <card> --follow`",
  ].map((p) => conflict.indexOf(p));
  expect(chain.every((k) => k >= 0)).toBe(true);
  expect(chain).toEqual([...chain].sort((a, b) => a - b));
  const rebased = between(ship, "After `rebased`", "When the card's patch is unchanged");
  expect(rebased.indexOf(STAGE1)).toBeLessThan(rebased.indexOf(FULL));
  const noPass = between(
    ship,
    "If ship prints `refused no-review-pass`",
    "On `refused rebase-conflict`",
  );
  expect(noPass.indexOf(REVIEW)).toBeLessThan(noPass.indexOf(FULL));
  expect(ship).toContain("that PASS carries over and no new review is needed");
  expect(text).toContain("Never ship failed or stale evidence");

  // Other requirements stay.
  expect(text).toContain(
    'When `devd review` refuses with `cap-reached`, run `devd stuck "<finding and what you need>" --cause "<what failed and why>" --tried "<what you tried>"` once, then end the turn',
  );
  expect(text).toContain(
    "never run `devd review` again after `cap-reached` until the cap is raised",
  );
  expect(text).toContain("--closeout");
  expect(text).toContain("A message that starts `devd verifier:`");
  expect(text).toContain("Run `devd done --card <card>`");
  expect(text).toContain("read `decisions.md`");
  expect(text).not.toContain("600");
}

describe("the Engineer verification sequence", () => {
  test("the production role holds the sequence", () => {
    sequence(flat);
  });

  test("the rendered role does not name test_ids", () => {
    expect(rendered).toContain("fix_check");
    expect(rendered).not.toContain("test_ids");
  });

  test("a role that keeps the old contradiction fails the sequence", () => {
    const prohibition =
      "- Never run `bash scripts/test-run.sh` or `devd verify --full` between review rounds, and never start a broad run of the whole suite to find a cause; run the focused checks and the focused failing test.";
    const olds = [
      "Do not run `devd verify` or `bash scripts/test-run.sh` between review rounds.",
      "A review fix does not need a verify before the next `devd review`.",
      "Never run stage1 verification between review rounds.",
    ];
    for (const old of olds) {
      expect(() => sequence(flat.replace(prohibition, old))).toThrow();
      const repair = "While you repair, run focused checks";
      expect(() => sequence(flat.replace(repair, `${old} ${repair}`))).toThrow();
    }
  });

  test("the rendered role in a fixture names the four paths with their literal commands", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".devd"));
    writeFileSync(join(dir, "role.md"), rendered);
    writeFileSync(
      join(dir, "t.test.ts"),
      'import{expect,test}from"bun:test";test("works",()=>{expect(1).toBe(1)});\n',
    );
    const checkPath = join(dir, ".devd", "check.json");
    writeFileSync(
      checkPath,
      JSON.stringify({
        targeted_tests: ["t.test.ts"],
        fix_check: {
          command: [
            "bun",
            "test",
            "--reporter=junit",
            "--reporter-outfile=.devd/junit.xml",
            "t.test.ts",
          ],
          test_files: ["t.test.ts"],
        },
      }),
    );
    const check = readCheck(checkPath);
    expect(check.ok && check.value.class).toBe("fix_check");
    const role = readFileSync(join(dir, "role.md"), "utf8").replace(/\s+/g, " ");
    sequence(role);
    // The role's stage1 command names the check file this fixture holds.
    const named = /--check (\.devd\/check\.json)/.exec(role)?.[1] ?? "";
    expect(readFileSync(join(dir, named), "utf8")).toContain("t.test.ts");
    for (const literal of [
      "devd verify --card <card> --check .devd/check.json",
      "devd review --card <card>",
      "devd verify --full --card <card>",
      "devd ship <card> --follow",
      "git rebase origin/<default_branch>",
      "`refused no-review-pass`",
    ]) {
      expect(role).toContain(literal);
    }
    expect(role.indexOf("devd verify --card <card> --check")).toBeLessThan(
      role.indexOf("devd verify --full --card <card>"),
    );
  });
});
