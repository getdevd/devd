/** The ask-the-owner release text is pinned by a fixture, so an edit to it fails here. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const tlPrompt = (mode: "ask" | "auto") =>
  readFileSync(writeRolePrompt(tempDir(), "tl", mode), "utf8");

describe("ask release text", () => {
  test("equals the fixture character for character", () => {
    const fixture = readFileSync(join(REPO_ROOT, "test/fixtures/roles/release-ask.md"), "utf8");
    expect(fixture.split("No Engineer is running (`devd sessions --json`).").length).toBe(2);
    const role = (name: string) => readFileSync(join(REPO_ROOT, "roles", name), "utf8");
    expect(tlPrompt("ask")).toBe(
      `${role("tl.md")}\n${role("tl-scan.md")}\n${fixture}\n${role("autonomy.md")}\n${role("environment-recovery.md")}`,
    );
    expect(readFileSync(join(REPO_ROOT, "roles/release.md"), "utf8")).toBe(fixture);
  });
});
