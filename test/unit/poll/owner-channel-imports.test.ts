import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";

const POLL = join(import.meta.dir, "../../../src/poll");

/**
 * The module specifier of each import in source text, from its syntax tree: static, type-only,
 * side-effect and `export ... from` forms, `import x = require()`, and `import()` or
 * `require()` calls with a literal. Comments inside the statement do not matter.
 */
function specifiersOfSource(src: string): string[] {
  const found: string[] = [];
  const literal = (node: ts.Node | undefined) => {
    if (node !== undefined && ts.isStringLiteralLike(node)) found.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) literal(node.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      literal(node.argument.literal);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      literal(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("x.ts", src, ts.ScriptTarget.Latest, true));
  return found;
}

/** The specifiers of a file of src/poll; none when the file does not exist. */
function specifiers(file: string): string[] {
  let src = "";
  try {
    src = readFileSync(join(POLL, file), "utf8");
  } catch {
    return [];
  }
  return specifiersOfSource(src);
}

describe("owner push and reply are channel-neutral", () => {
  test("the scan sees every import form, with comments inside the statement", () => {
    const src = [
      'import /* c */ "./a.ts";',
      'import type { X } from /* c */ "./b.ts";',
      'export * from "./c.ts";',
      'export type { Y } from "./d.ts";',
      'const m = await import(/* c */ "./e.ts");',
      'const r = require(/* c */ "./f.ts");',
      'type T = import("./g.ts").T;',
      'import h = require("./h.ts");',
    ].join("\n");
    expect(specifiersOfSource(src)).toEqual([
      "./a.ts",
      "./b.ts",
      "./c.ts",
      "./d.ts",
      "./e.ts",
      "./f.ts",
      "./g.ts",
      "./h.ts",
    ]);
  });

  test("owner-push.ts and owner-reply.ts import no telegram module", () => {
    const channel = specifiers("owner-channel.ts");
    expect(channel.length).toBeGreaterThan(0);
    for (const file of ["owner-push.ts", "owner-reply.ts"]) {
      const found = specifiers(file);
      expect(found.length).toBeGreaterThan(0);
      expect(found.filter((s) => /telegram/i.test(s))).toEqual([]);
    }
  });
});
