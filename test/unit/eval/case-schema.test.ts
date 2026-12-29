import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadCases } from "../../../src/eval/role.ts";
import { tempDir } from "../../helpers/tmp.ts";

const base = { name: "a", prompt: "p", canned: {}, expected: [["x"]], forbidden: [] };

function loadWith(extra: object) {
  const dir = tempDir();
  mkdirSync(join(dir, "a"));
  writeFileSync(join(dir, "a", "case.json"), JSON.stringify({ ...base, ...extra }));
  return loadCases(dir);
}

test("a case takes the role, owner and rule keys and still rejects any other key", () => {
  expect(loadWith({ role: "tl", owner: "no", rule: "d-1" }).ok).toBe(true);
  expect(loadWith({ role: "boss" }).ok).toBe(false);
  expect(loadWith({ rule: "" }).ok).toBe(false);
  expect(loadWith({ extra: 1 }).ok).toBe(false);
});
