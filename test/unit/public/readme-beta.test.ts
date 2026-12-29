import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const text = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
const parts = text.split(/^## /m);
/** The text of the section "Beta", without its heading, with white space made one space. */
const beta = (parts.find((p) => p.startsWith("Beta\n")) ?? "")
  .replace(/^Beta\n/, "")
  .replace(/\s+/g, " ");

describe("README section 'Beta'", () => {
  test("it comes right after the section Talk to Dave", () => {
    const names = parts.map((p) => p.split("\n")[0]);
    expect(names[names.indexOf("Beta") - 1]).toBe("Talk to Dave");
  });
  test("it says devd is a beta", () => expect(beta).toContain("devd is a beta"));
  test("it says commands and config can change between releases", () => {
    expect(beta).toContain("commands and config can change between releases");
  });
  test("it tells the user to start where a wrong merge does little harm", () => {
    expect(beta).toContain("a wrong merge does little harm");
  });
  test("it names SECURITY.md and the issues of the repo", () => {
    expect(beta).toContain("`SECURITY.md`");
    expect(beta).toContain("issues of this repo");
  });
  test("the README gives no number of cards or pull requests per day", () => {
    expect(text).not.toMatch(/\d+\s+(cards?|pull requests?|PRs?)\s+(per|a|each|every)\s+day/i);
    expect(text).not.toMatch(/per day/i);
  });
});
