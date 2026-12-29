/** Run only by test/helpers/helpers.test.ts: makes a temp dir and prints its path. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

test("the second file makes a temp dir", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "x"), "x");
  console.log(`TEMPDIR ${dir}`);
  expect(dir).not.toBe("");
});
