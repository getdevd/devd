/**
 * Role texts and source files do not tell an agent to run the deprecated `devd done --blocked`.
 * The alias itself (src/cli/done.ts) and the router's usage line (src/cli/router.ts) keep it.
 * The files are read from the disk, so a new file is covered with no edit here.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const ALLOWED = new Set(["src/cli/done.ts", "src/cli/router.ts"]);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

/** A comment line break and its leading `*` or `//` become one space, so a split phrase joins. */
function collapse(text: string): string {
  return text.replace(/\n\s*(\*|\/\/)/g, " ").replace(/\s+/g, " ");
}

const files = [
  ...walk(join(REPO_ROOT, "roles")),
  ...walk(join(REPO_ROOT, "src")).filter((f) => f.endsWith(".ts")),
]
  .map((f) => relative(REPO_ROOT, f))
  .filter((f) => !ALLOWED.has(f));

describe("no --blocked in role texts and source", () => {
  test("the scan covers the role texts and the resume messages", () => {
    expect(files).toContain("roles/engineer.md");
    expect(files).toContain("src/sessions/lifecycle.ts");
    expect(files).not.toContain("src/cli/done.ts");
  });

  test("the collapse joins a phrase split over two comment lines", () => {
    expect(collapse("a `devd done --card <card>\n * --blocked` b")).toContain("<card> --blocked");
    expect(collapse("a --card <card>\n   // --blocked")).toContain("<card> --blocked");
  });

  test("no file holds --blocked", () => {
    const hits = files.filter((f) =>
      // `card create --blocked-by` is a different flag.
      /--blocked(?!-by)/.test(collapse(readFileSync(join(REPO_ROOT, f), "utf8"))),
    );
    expect(hits).toEqual([]);
  });
});
