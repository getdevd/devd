import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

test("the planner role text tells the Planner to pass --blocked-by and forbids no such flag", () => {
  const text = readFileSync(join(ROOT, "roles/planner.md"), "utf8");
  expect(text).toContain("`--blocked-by <id>` once for each dependency");
  expect(text).not.toMatch(/never[^.\n]*--blocked-by/i);
});

test("the role eval loads a planner case that expects a blocker flag on create", async () => {
  const m = await import("../../../src/eval/role.ts");
  const loaded = m.loadCases(join(ROOT, "evals/roles/planner"));
  expect(loaded.ok).toBe(true);
  const cases = loaded.ok ? loaded.value : [];
  const c = cases.find((x) => x.role === "planner");
  expect(c).toBeDefined();
  const create = (c?.expected ?? []).find((e) => e[0] === "card" && e[1] === "create");
  expect(create).toContain("--blocked-by");
  expect(m.roleText("planner")).toContain("--blocked-by");
});

test("a ... in an expected command skips any run of arguments", async () => {
  const m = await import("../../../src/eval/role.ts");
  const call = ["card", "create", "T", "--body-file", "f", "--blocked-by", "A-1"];
  expect(m.matches(call, ["card", "create", "...", "--blocked-by", "A-1"])).toBe(true);
  expect(m.matches(call, ["card", "create", "...", "--blocked-by", "A-2"])).toBe(false);
  expect(m.matches(call, ["card", "move", "..."])).toBe(false);
});
