import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const RULE =
  "Every model output in devd has a schema. Free text lives only inside named fields. Never parse a whole model reply with a regex.";
const read = (): string => {
  try {
    return readFileSync(join(import.meta.dir, "../../../CLAUDE.md"), "utf8");
  } catch {
    return "";
  }
};

describe("CLAUDE.md model output rule", () => {
  test("contains the rule paragraph verbatim", () => {
    expect(read()).toContain(RULE);
  });
  test("states the rule once", () => {
    expect(read().split(RULE).length - 1).toBe(1);
  });
});
