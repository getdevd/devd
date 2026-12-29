/** The gate makes the folder of its overrun and load files, as a fresh clone has no .devd folder. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

test("scripts/test-run.sh makes the folder of the overrun and load files before it writes them", () => {
  const lines = readFileSync(join(REPO_ROOT, "scripts/test-run.sh"), "utf8").split("\n");
  const mkdir = lines.findIndex(
    (l) =>
      l.includes("mkdir -p") &&
      l.includes("DEVD_TEST_OVERRUN_FILE") &&
      l.includes("DEVD_TEST_LOAD_FILE"),
  );
  const truncate = lines.findIndex(
    (l) =>
      l.startsWith("[[ -n ") &&
      l.endsWith(']] && : >"$DEVD_TEST_OVERRUN_FILE"') &&
      l.includes("OVERRUN"),
  );
  expect(mkdir).toBeGreaterThan(-1);
  expect(truncate).toBeGreaterThan(mkdir);
});
