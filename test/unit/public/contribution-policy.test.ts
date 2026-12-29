import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

/** The required text of CONTRIBUTING.md. */
const MAINTAINER = [
  "The main branch takes pull requests only.",
  "A merge needs passing CI and a Signed-off-by line on each commit.",
  "Pull requests are open to collaborators only.",
  "Force push and branch deletion are blocked.",
  "Only the release job creates release tags.",
  "Only the maintainer marks a release stable.",
  "Workers are on no bypass list.",
  "Publishing credentials belong to the trusted release job.",
];
const OUTSIDE =
  "If you are not a collaborator, open an issue, because a pull request from you is not accepted.";
const contributing = readFileSync(join(REPO_ROOT, "CONTRIBUTING.md"), "utf8");

describe("maintainer policy", () => {
  test("CONTRIBUTING.md holds both sections and every required sentence", () => {
    expect(contributing).toContain("\n## Maintainer and merge policy\n");
    expect(contributing).toContain("\n## How to contribute\n");
    for (const s of [...MAINTAINER, OUTSIDE]) expect(contributing).toContain(s);
  });
});
