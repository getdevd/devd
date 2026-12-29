import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startHome } from "../helpers/test-home.ts";

const root = join(import.meta.dir, "..", "..", "src");
const transpiler = new Bun.Transpiler({ loader: "ts" });

// The owner rules file stays outside the repo (see scripts/owner-scan.sh). A machine whose
// starting HOME has none (a new empty one) is checked with the example rules.
const localRules = join(startHome, ".devd", "owner-scan.rules");
const fixtureRules = join(root, "..", "scripts", "owner-scan.rules.example");
const rulesPath =
  process.env.OWNER_SCAN_RULES ??
  (process.env.DEVD_VERIFIER_OWNER_SCAN_PASSED === "1" || !existsSync(localRules)
    ? fixtureRules
    : localRules);

describe("runtime source", () => {
  test("holds no owner value outside comments", () => {
    const rules = readFileSync(rulesPath, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "" && !l.trim().startsWith("#"))
      .map((l) => new RegExp(l));
    expect(rules.length).toBeGreaterThan(0);
    const files = [...new Bun.Glob("**/*.ts").scanSync(root)].filter((f) => !f.includes(".test."));
    expect(files.length).toBeGreaterThan(50);
    const hits: string[] = [];
    for (const f of files) {
      const code = transpiler.transformSync(readFileSync(join(root, f), "utf8"));
      if (code.includes("devd-next@devd-next")) hits.push(`${f}: devd-next@devd-next`);
      for (const re of rules) if (re.test(code)) hits.push(`${f}: ${re.source}`);
    }
    expect(hits).toEqual([]);
  });
});
