/** Run only by test/helpers/helpers.test.ts: leaks a variable and the working directory. */
import { expect, test } from "bun:test";

test("a test that changes process.env and the cwd and does not restore them", () => {
  process.env.DEVD_LEAKED_BY_A_TEST = "1";
  // Any directory that is not the cwd (the repo root): this fixture's own.
  process.chdir(import.meta.dir);
  expect(process.env.DEVD_LEAKED_BY_A_TEST).toBe("1");
});
