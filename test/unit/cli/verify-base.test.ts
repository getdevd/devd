import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "../../../src/core/result.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const DIR = "test/integration";
const NEW = `${DIR}/cli/new-thing.test.ts`;

test("the row scope reads both base tables at the commit it is given", async () => {
  const mod = await import("../../../src/cli/verify.ts");
  expect(mod.rowScope).toBeDefined();
  const cwd = tempDir("verify-base-");
  mkdirSync(join(cwd, DIR), { recursive: true });
  const manifest = JSON.stringify([{ file: "cli/old-m.test.ts", why: "w", budget_s: 5 }]);
  // The work tree matches the base manifest and edits the budget row of another file.
  writeFileSync(join(cwd, DIR, "manifest.json"), manifest);
  writeFileSync(join(cwd, DIR, "budgets-4core.json"), JSON.stringify({ "cli/old-b.test.ts": 9 }));
  const showManifest = `show abc1234:${DIR}/manifest.json`;
  const showBudgets = `show abc1234:${DIR}/budgets-4core.json`;
  const seen: string[] = [];
  const git: GitRunner = async ({ args }) => {
    seen.push(args.join(" "));
    const out = (exitCode: number, stdout = "") => ok({ exitCode, stdout, stderr: "" });
    if (args[0] === "cat-file") return out(1);
    if (args.join(" ") === showManifest) return out(0, manifest);
    if (args.join(" ") === showBudgets) return out(0, JSON.stringify({ "cli/old-b.test.ts": 5 }));
    return out(1);
  };
  const scope = await mod.rowScope([NEW], git, cwd, "abc1234");
  expect(scope?.files).toEqual([NEW]);
  expect(seen).toContain(showManifest);
  expect(seen).toContain(showBudgets);
  expect(scope?.refused).toEqual(["budgets-4core.json:cli/old-b.test.ts"]);
  expect(seen.some((a) => a.includes("origin/main"))).toBe(false);
});
