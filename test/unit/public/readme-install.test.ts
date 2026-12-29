import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

describe("README install section", () => {
  test("says the install prompt installs the newest stable release and names the stable command", () => {
    const text = readFileSync(join(REPO_ROOT, "README.md"), "utf8").replace(/\s+/g, " ");
    expect(text).toContain("installs the newest stable release");
    expect(text).toContain("scripts/release-stable.sh <version>");
  });
});
