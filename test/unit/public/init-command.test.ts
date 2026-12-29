import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

// A missing file reads as empty text, so a test fails by assertion and not by a thrown error.
const read = (file: string) =>
  existsSync(join(REPO_ROOT, file)) ? readFileSync(join(REPO_ROOT, file), "utf8") : "";

describe("plugin/commands/init.md", () => {
  test("holds the command text of each setup step, in order", () => {
    const text = read("plugin/commands/init.md");
    const steps = [
      "install.sh",
      "devd doctor",
      "devd init",
      "run this in your own terminal: devd init",
      "git symbolic-ref refs/remotes/origin/HEAD",
      "devd repo add <path> --default-branch <branch> --project <project>",
      "tick.auto_spawn",
      "bun -e",
    ];
    // Each step is found after the one before it; the list of steps that are not is empty.
    const late: string[] = [];
    let at = -1;
    for (const step of steps) {
      const found = text.indexOf(step, at + 1);
      if (found <= at) late.push(step);
      else at = found;
    }
    expect(late).toEqual([]);
  });
});

describe("README install section", () => {
  test("names getdevd/devd and the init command and sets no release repo", () => {
    const text = read("README.md");
    const install = text.slice(text.indexOf("## Install"), text.indexOf("## Your first task"));
    expect(install).toContain("getdevd/devd");
    expect(install).toContain("plugin/commands/init.md");
    expect(install).not.toContain("DEVD_RELEASE_REPO");
    expect(install).not.toContain("REPO=");
  });
});
