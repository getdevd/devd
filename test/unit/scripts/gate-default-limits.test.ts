/** The default gate limits: the 400 s warning and the 600 s hard stop, in all four places. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GATE_CEILING_S } from "../../../src/verify/verify.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";

test("scripts/test-run.sh defaults are TOTAL_BUDGET_S 400 and CEILING_S 600", () => {
  const script = readFileSync(join(REPO_ROOT, "scripts/test-run.sh"), "utf8");
  const value = (name: string) => Number(new RegExp(`^${name}=(\\d+)$`, "m").exec(script)?.[1]);
  expect(value("TOTAL_BUDGET_S")).toBe(400);
  expect(value("CEILING_S")).toBe(600);
  // Every assignment of either name, of any form: the default line and the one line that reads
  // the repo config's value. A later assignment by variable or arithmetic would add a line.
  for (const name of ["TOTAL_BUDGET_S", "CEILING_S"]) {
    const code = script.split("\n").filter((l) => !l.trimStart().startsWith("#"));
    const assigned = code.filter((l) => new RegExp(`\\b${name}=`).test(l));
    expect(assigned).toEqual([
      `${name}=${name === "CEILING_S" ? 600 : 400}`,
      expect.stringContaining(`${name}) ${name}=$((10#$limit_value))`),
    ]);
  }
});

test("the verify and config defaults of the ceiling are 600 s", () => {
  expect(GATE_CEILING_S).toBe(600);
  const config = readFileSync(join(REPO_ROOT, "src/core/config.ts"), "utf8");
  expect(/GATE_CEILING_DEFAULT_S = (\d+);/.exec(config)?.[1]).toBe("600");
  expect(config).toContain("g?.ceiling_s ?? GATE_CEILING_DEFAULT_S");
});
