/**
 * The auto release text no longer waits for an idle Engineer; the ask text is unchanged.
 * Both are read from the TL prompt, as the code assembles it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { tempDir } from "../../helpers/tmp.ts";

const tlPrompt = (mode: "ask" | "auto") =>
  readFileSync(writeRolePrompt(tempDir(), "tl", mode), "utf8");

describe("auto release text", () => {
  const text = tlPrompt("auto");

  test("the When to release list holds exactly three bullets, in order", () => {
    const section = /### When to release\n\n([\s\S]*?)\n\nThe version/.exec(text)?.[1] ?? "";
    const [lead, ...bullets] = section.split("\n");
    expect(lead).toBe("Release only when all of these hold:");
    expect(bullets.filter((b) => b !== "")).toEqual([
      "- The ready list is empty.",
      "- At least one card has merged since the last release.",
      "- No card titled `Release <version>` exists in any state (`devd card list` and `devd card list --backlog`).",
    ]);
    expect(text).not.toContain("No Engineer is running");
  });

  test("the fixed release card block and its command stay", () => {
    expect(text).toContain(
      [
        "## Goal",
        "Prepare devd <version> by updating its version manifests. Publication after merge belongs to the EM under the release recipe.",
        "",
        "## No real run",
        "The card changes only three manifest version fields. The release script builds and runs the release after merge.",
        "",
        "## Acceptance criteria",
        "C1 | kind: pre-merge | assert: The version is <version> in `package.json`, `plugin/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`.",
        "C2 | kind: pre-merge | assert: The card changes only those three manifest version fields; it changes no behavior.",
      ].join("\n"),
    );
    expect(text).toContain(
      'devd card create "Release <version>" --body-file <file> --project <p> --type feature --priority high',
    );
  });
});
