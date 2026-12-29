import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EvalCase, loadCases, matches, roleText } from "../../../src/eval/role.ts";

const ROOT = join(import.meta.dir, "../../../");
const PLANNER = readFileSync(join(ROOT, "roles/planner.md"), "utf8");
const CASES = join(ROOT, "evals/planner/cases");

function planner() {
  const loaded = loadCases(CASES);
  // A base without the cases directory gives no cases, so the asserts below fail by assertion.
  return loaded.ok ? loaded.value : [];
}

test("the planner role text allows devd tell em and a named milestone", () => {
  expect(PLANNER).toContain('`devd tell em "<text>"`');
  expect(PLANNER).toContain("`--milestone <name>`");
  expect(PLANNER).not.toMatch(/Run only these three commands/);
});

test("the discussion rule lets a human-requested tell to the EM run before any plan", () => {
  const rule = PLANNER.split("\n").find((l) => l.includes("Until then write no card")) ?? "";
  expect(rule).toContain(
    'with one exception: when the human asks you to tell the EM something, run `devd tell em "<text>"` at once',
  );
});

test("the planner role text moves a spec-passed card to Todo and keeps others in the backlog", () => {
  expect(PLANNER).toContain("verdict is PASS, run `devd card move <id> todo --project <p>`");
  expect(PLANNER).toContain("A card without a PASS stays in the backlog");
  expect(PLANNER).not.toMatch(/Never run `devd card move`/);
});

test("the planner role text is the planner eval system prompt", () => {
  expect(roleText("planner")).toBe(PLANNER);
});

test("each planner case loads and has the role planner", () => {
  const cases = planner();
  expect(cases.length).toBeGreaterThanOrEqual(4);
  for (const c of cases) expect(EvalCase.safeParse(c).success).toBe(true);
  expect(cases.every((c) => c.role === "planner")).toBe(true);
});

test("a planner case expects a tell to the EM", () => {
  expect(planner().some((c) => c.expected.some((e) => e[0] === "tell" && e[1] === "em"))).toBe(
    true,
  );
});

test("a planner case expects card create with --milestone", () => {
  const hit = planner().some((c) =>
    c.expected.some((e) => e[0] === "card" && e[1] === "create" && e.includes("--milestone")),
  );
  expect(hit).toBe(true);
});

test("planner cases expect the Todo move after a PASS and forbid any move after a FAIL", () => {
  const cases = planner();
  const pass = cases.find((c) => c.canned["review spec"]?.includes("PASS"));
  const fail = cases.find((c) => c.canned["review spec"]?.includes("FAIL"));
  expect(pass?.expected.some((e) => e[0] === "card" && e[1] === "move" && e.includes("todo"))).toBe(
    true,
  );
  expect(fail?.forbidden.some((e) => e[0] === "card" && e[1] === "move")).toBe(true);
});

test("an argument ... in an expected command matches the later arguments in any order", () => {
  const call = ["card", "create", "T", "--milestone", "M6.4", "--project", "p"];
  expect(matches(call, ["card", "create", "T", "...", "--milestone", "M6.4"])).toBe(true);
  expect(matches(call, ["card", "create", "...", "--project", "q"])).toBe(false);
  expect(matches(["card"], ["card", "create", "..."])).toBe(false);
});
