import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded here so a base without `touchLines` fails each test by assertion, not by a load error.
const mod = await import("../../../src/cli/review-spec.ts").catch(() => null);

function touchLines(text: string, cwd: string): string[] {
  expect(mod?.touchLines).toBeDefined();
  return mod?.touchLines(text, cwd) ?? [];
}

function repo(files: Record<string, string>): string {
  const dir = tempDir();
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const DRAFT = "Edit `src/a/foo.ts`.";

function linesFor(testBody: string, source = "src/a/foo.ts", draft = DRAFT): string[] {
  const dir = repo({
    [source]: "",
    "src/b/foo.ts": "",
    "test/unit/t.test.ts": testBody,
  });
  return touchLines(draft, dir);
}

const USES = "test test/unit/t.test.ts uses src/a/foo.ts run by test:gate";

describe("touchLines: matching by import", () => {
  test("an import matches; the file name in a comment does not", () => {
    const dir = repo({
      "src/a/foo.ts": "",
      "test/unit/a.test.ts": 'import { x } from "../../src/a/foo";',
      "test/unit/b.test.ts": "// see foo.ts",
    });
    expect(touchLines(DRAFT, dir)).toEqual([
      "test test/unit/a.test.ts uses src/a/foo.ts run by test:gate",
    ]);
  });

  test("a different module of the same name gets no line", () => {
    expect(linesFor('import { x } from "../../src/b/foo";')).toEqual([]);
  });

  test("require matches the same module only", () => {
    expect(linesFor('const x = require("../../src/a/foo");')).toEqual([USES]);
    expect(linesFor('const x = require("../../src/b/foo");')).toEqual([]);
  });

  test("export from, dynamic import and the .ts extension match", () => {
    expect(linesFor('export { x } from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('const m = await import("../../src/a/foo");')).toEqual([USES]);
    expect(linesFor('import { x } from "../../src/a/foo.ts";')).toEqual([USES]);
  });

  test("type-only imports and re-exports match", () => {
    expect(linesFor('import type { T } from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('import { type T, x } from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('export type { T } from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('import type * as ns from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('import /* c */ type { T } from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('import type /* c */ { T } from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('import {\n // c\n type T } from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('export /* c */ type /* d */ * from "../../src/a/foo";')).toEqual([USES]);
    expect(linesFor('export type T = number;\nimport type { U } from "../../src/b/foo";')).toEqual(
      [],
    );
  });

  test("a regex literal with a quote does not hide a type-only import", () => {
    expect(linesFor('const r = /"/;\nimport type { T } from "../../src/a/foo";')).toEqual([USES]);
    expect(
      linesFor('const f = () => { return /"/; };\nimport type { T } from "../../src/a/foo";'),
    ).toEqual([USES]);
    expect(linesFor('if (a) /"/.test(b);\nimport type { T } from "../../src/a/foo";')).toEqual([
      USES,
    ]);
    expect(linesFor("const r = /[']/g;\nimport type { T } from '../../src/a/foo';")).toEqual([
      USES,
    ]);
  });

  test("a specifier that holds the word type is not altered", () => {
    const dir = repo({
      "src/a/type.ts": "",
      "test/unit/t.test.ts": 'import a from "../../src/a/type";',
    });
    expect(touchLines("Edit `src/a/type.ts`.", dir)).toEqual([
      "test test/unit/t.test.ts uses src/a/type.ts run by test:gate",
    ]);
  });

  test("a trailing /index matches a draft that names index.ts", () => {
    const dir = repo({
      "src/a/foo/index.ts": "",
      "test/unit/t.test.ts": 'import { x } from "../../src/a/foo/index";',
      "test/unit/u.test.ts": 'import { x } from "../../src/a/foo";',
    });
    expect(touchLines("Edit `src/a/foo/index.ts`.", dir)).toEqual([
      "test test/unit/t.test.ts uses src/a/foo/index.ts run by test:gate",
      "test test/unit/u.test.ts uses src/a/foo/index.ts run by test:gate",
    ]);
  });

  test("imports in comments and strings do not match", () => {
    expect(linesFor('// import x from "../../src/a/foo";')).toEqual([]);
    expect(linesFor('/* import x from "../../src/a/foo"; */')).toEqual([]);
    expect(linesFor("/* a\n b */ // c\nconst s = 'import x from \"../../src/a/foo\"';")).toEqual(
      [],
    );
    expect(linesFor('const s = `import x from "../../src/a/foo"`;')).toEqual([]);
  });

  test("a bare specifier or a missing file is skipped", () => {
    expect(linesFor('import x from "foo";\nimport y from "../../src/a/none";')).toEqual([]);
  });
});

describe("touchLines: the test:gate mark", () => {
  test("only a file under test/unit or test/integration is marked", () => {
    const body = 'import "../../src/a/foo";';
    const dir = repo({
      "src/a/foo.ts": "",
      "test/unit/u.test.ts": body,
      "test/integration/i.test.ts": body,
      "test/helpers/h.ts": body,
    });
    expect(touchLines(DRAFT, dir)).toEqual([
      "test test/helpers/h.ts uses src/a/foo.ts",
      "test test/integration/i.test.ts uses src/a/foo.ts run by test:gate",
      "test test/unit/u.test.ts uses src/a/foo.ts run by test:gate",
    ]);
  });
});

describe("touchLines: only real module specifiers", () => {
  test("a property call, a nonliteral argument and a type-import comment do not match", () => {
    expect(linesFor('x.require("../../src/a/foo");\nfoo.import("../../src/a/foo");')).toEqual([]);
    expect(linesFor('const p = "../../src/a/foo";\nawait import(p);')).toEqual([]);
    expect(linesFor('// import type { T } from "../../src/a/foo";')).toEqual([]);
    expect(linesFor('/** import type { T } from "../../src/a/foo"; */')).toEqual([]);
  });

  test("a dynamic import inside a template interpolation matches", () => {
    const tick = String.fromCharCode(96);
    const wrap = (inner: string) => `const s = ${tick}${inner}${tick};`;
    expect(linesFor(wrap("$" + '{await import("../../src/a/foo")} text'))).toEqual([USES]);
    expect(linesFor(wrap('import "../../src/a/foo"'))).toEqual([]);
    const body = "$" + '{await import("../../src/a/foo")}';
    expect(linesFor(wrap(`import /* ${body} */ x`))).toEqual([USES]);
    expect(linesFor(wrap(`import type x ${body} from`))).toEqual([USES]);
  });
});
