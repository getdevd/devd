import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { removeTempDirs, tempDir } from "../../helpers/tmp.ts";

/** Loaded at run time, so a tree without the lists fails each test by assertion, not by import. */
const loaded = await import("../../helpers/public-tree.ts").catch(() => undefined);
function lib(): typeof import("../../helpers/public-tree.ts") {
  expect(loaded).toBeDefined();
  if (loaded === undefined) throw new Error("test/helpers/public-tree.ts is missing");
  return loaded;
}

afterEach(removeTempDirs);

/** A scratch tree with the given files, each holding the given text. */
function tree(files: Record<string, string>): string {
  const root = tempDir();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("the public tree", () => {
  test("each file of scripts/ and docs/ is on a keep list", () => {
    const files = [
      ...lib().filesUnder(REPO_ROOT, "scripts"),
      ...lib().filesUnder(REPO_ROOT, "docs"),
    ];
    expect(files.length).toBeGreaterThan(0);
    expect(lib().outsideLists(files)).toEqual([]);
  });

  test("each file on a keep list that exists is a file the lists name once", () => {
    expect(new Set(lib().KEEP_SCRIPTS).size).toBe(lib().KEEP_SCRIPTS.length);
    expect(new Set(lib().KEEP_DOCS).size).toBe(lib().KEEP_DOCS.length);
  });

  test("a planted file outside the lists fails the check", () => {
    expect(
      lib().outsideLists(["scripts/proof/x.ts", "scripts/e2e/run.ts", "docs/plans/p.md"]),
    ).toEqual(["scripts/proof/x.ts", "docs/plans/p.md"]);
    expect(lib().outsideLists(["scripts/lint.sh", "docs/network.md"])).toEqual([]);
  });

  test("a product file names only scripts and docs that exist", () => {
    expect(lib().missingNames(REPO_ROOT)).toEqual([]);
  });

  test("a planted name of a missing script fails the check", () => {
    const root = tree({
      "src/a.ts": "// run scripts/gone.sh and see docs/network.md and scripts/in-tests.sh\n",
      "docs/network.md": "",
      "test/integration/scripts/in-tests.sh": "",
      "package.json": "{}",
    });
    expect(lib().missingNames(root)).toEqual([{ file: "src/a.ts", name: "scripts/gone.sh" }]);
  });

  test("a name needs a file extension", () => {
    expect(lib().namedPaths("see scripts/*.sh, scripts/<name>.sh and scripts/lint.sh.")).toEqual([
      "scripts/lint.sh",
    ]);
  });

  test("each relative import of a script in test/ resolves", () => {
    expect(lib().brokenScriptImports(REPO_ROOT)).toEqual([]);
  });

  test("a planted import of a missing script fails the check", () => {
    const root = tree({
      "test/unit/a.test.ts": `import { x } from "../../${"scripts"}/gone.ts";\n`,
      "test/unit/b.test.ts": `import { y } from "../../${"scripts"}/here.ts";\n`,
      "scripts/here.ts": "",
      "test/c.test.ts": `import { z } from "../${"scripts"}/missing.ts";\n`,
      "test/d.test.ts": `const m = await import("./${"scripts"}/missing.ts");\n`,
    });
    expect(lib().brokenScriptImports(root)).toEqual([
      "test/c.test.ts: ../scripts/missing.ts",
      "test/d.test.ts: ./scripts/missing.ts",
      "test/unit/a.test.ts: ../../scripts/gone.ts",
    ]);
  });
});
