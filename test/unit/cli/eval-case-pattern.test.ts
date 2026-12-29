import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const schema = JSON.parse(readFileSync("schemas/eval-case.schema.json", "utf8"));
const pattern = new RegExp(schema.properties.card.pattern);

describe("eval case card pattern", () => {
  test.each(["MOX-1", "MOX-1769", "MOX-2048", "A1-20", "ZZ9-0"])("accepts %p", (key) => {
    expect(pattern.test(key)).toBe(true);
  });

  test.each(["", "mox-1", "MOX-", "MOX1", "1AB-5", "MOX-1x", "xMOX-1", "MOX-1\nMOX-2", "-5"])(
    "refuses %p",
    (key) => {
      expect(pattern.test(key)).toBe(false);
    },
  );
});
