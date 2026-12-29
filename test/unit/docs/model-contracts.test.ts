import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scanModelCalls } from "../../helpers/model-call-scan.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROOT = join(import.meta.dir, "../../..");

/** The ids of the `### <id>` headings of the document. */
function documentedIds(doc: string): string[] {
  return [...doc.matchAll(/^### (\S+:\S+#\d+)\s*$/gm)].map((m) => m[1] ?? "");
}

/** The problems of the scan against the document: an id with no entry, an entry with no id. */
function problems(root: string, dirs: readonly string[], doc: string): string[] {
  const found = scanModelCalls(root, dirs).map((s) => s.id);
  const entries = documentedIds(doc);
  return [
    ...found.filter((id) => !entries.includes(id)).map((id) => `no entry for ${id}`),
    ...entries.filter((id) => !found.includes(id)).map((id) => `no call site for ${id}`),
    ...entries.filter((id, i) => entries.indexOf(id) !== i).map((id) => `two entries for ${id}`),
  ];
}

const DOC = readFileSync(join(ROOT, "docs/model-contracts.md"), "utf8");
const FIELDS = [
  "Request type:",
  "Response schema:",
  "Provider gets the schema:",
  "Runtime validation:",
  "Evidence:",
];

describe("docs/model-contracts.md", () => {
  test("has one entry per call site and no entry without one", () => {
    expect(scanModelCalls(ROOT, ["src"]).length).toBeGreaterThan(0);
    expect(problems(ROOT, ["src"], DOC)).toEqual([]);
  });

  test("every entry has the five fields", () => {
    const parts = DOC.split(/^### /m).slice(1);
    expect(parts.length).toBe(documentedIds(DOC).length);
    for (const part of parts) {
      const body = part.split(/^## /m)[0] ?? "";
      for (const field of FIELDS)
        expect([part.split("\n")[0], body.includes(field)]).toEqual([part.split("\n")[0], true]);
    }
  });

  test("a fixture function with two calls needs entries #1 and #2", () => {
    const dir = tempDir("model-contracts-");
    mkdirSync(join(dir, "src"));
    writeFileSync(
      join(dir, "src/two.ts"),
      "export async function two(r: { once(x: unknown): unknown }) {\n  r.once(1);\n  r.once(2);\n}\n",
    );
    const ids = scanModelCalls(dir, ["src"]).map((s) => s.id);
    expect(ids).toEqual(["src/two.ts:two#1", "src/two.ts:two#2"]);
    const one = "### src/two.ts:two#1\n";
    expect(problems(dir, ["src"], one)).toEqual(["no entry for src/two.ts:two#2"]);
    expect(problems(dir, ["src"], `${one}### src/two.ts:two#2\n### src/two.ts:two#3\n`)).toEqual([
      "no call site for src/two.ts:two#3",
    ]);
  });

  test("an unlisted call in a copy of src fails and names its id", () => {
    const dir = tempDir("model-contracts-");
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/unlisted-fixture.ts"),
      "export function sneaky(r: { once(x: unknown): unknown }) {\n  return r.once({});\n}\n",
    );
    expect(problems(dir, ["src"], DOC)).toEqual(["no entry for src/unlisted-fixture.ts:sneaky#1"]);
  });

  test("finds a schema flag written as a plain string or a template literal", () => {
    const dir = tempDir("model-contracts-");
    mkdirSync(join(dir, "src"));
    writeFileSync(
      join(dir, "src/flags.ts"),
      'export function flags() {\n  return ["--json-schema", `--output-schema`, `--other`];\n}\n',
    );
    expect(scanModelCalls(dir, ["src"]).map((s) => s.id)).toEqual([
      "src/flags.ts:flags#1",
      "src/flags.ts:flags#2",
    ]);
  });
});
