import { expect, test } from "bun:test";
import { resolve } from "node:path";
import ts from "@typescript/typescript6";

const root = resolve(import.meta.dir, "../../..");
const options: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.Preserve,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  skipLibCheck: true,
  types: [],
  lib: ["lib.esnext.d.ts"],
};

function aliasPair(node: ts.Node): [string, string] | null {
  const pair = ts.isVariableDeclaration(node)
    ? [node.name, node.initializer]
    : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ? [node.left, node.right]
      : null;
  if (
    pair === null ||
    pair[0] === undefined ||
    pair[1] === undefined ||
    !ts.isIdentifier(pair[0]) ||
    !ts.isIdentifier(pair[1])
  )
    return null;
  return [pair[0].text, pair[1].text];
}

function moveNames(file: ts.SourceFile): Set<string> {
  const names = new Set(["moveCard"]);
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const imported of bindings.elements) {
      if (imported.propertyName?.text === "moveCard") names.add(imported.name.text);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    const visit = (node: ts.Node) => {
      const alias = aliasPair(node);
      if (alias !== null && names.has(alias[1]) && !names.has(alias[0])) {
        names.add(alias[0]);
        changed = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return names;
}

function violations(program: ts.Program, files: readonly ts.SourceFile[]): string[] {
  const checker = program.getTypeChecker();
  const errors: string[] = [];
  const canBeDone = (type: ts.Type): boolean =>
    type.isUnion()
      ? type.types.some(canBeDone)
      : (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.String)) !== 0 ||
        (type.isStringLiteral() && type.value === "done");
  for (const file of files) {
    const path = file.fileName.replaceAll("\\", "/");
    const names = moveNames(file);
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: compiler traversal checks the two write boundaries in one pass.
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        if (ts.isPropertyAccessExpression(expression) && expression.name.text === "setState") {
          let owner: ts.Node | undefined = node.parent;
          while (owner !== undefined && !ts.isFunctionDeclaration(owner)) owner = owner.parent;
          const allowed =
            path.endsWith("/src/trackers/cards.ts") &&
            owner !== undefined &&
            ts.isFunctionDeclaration(owner) &&
            ["moveCard", "returnCard", "moveToBacklog"].includes(owner.name?.text ?? "");
          // This adapter forwards writes and invalidates its read cache; it makes no workflow decision.
          const transport =
            path.endsWith("/src/trackers/shared-reads.ts") &&
            ts.isIdentifier(expression.expression) &&
            expression.expression.text === "inner";
          if (!allowed && !transport) errors.push(`${path}: direct setState`);
        }
        // Resolving every unrelated call forces inference across the whole application.
        // Only the imported move helper needs a semantic state-argument check.
        const name = ts.isIdentifier(expression)
          ? expression.text
          : ts.isPropertyAccessExpression(expression)
            ? expression.name.text
            : "";
        if (names.has(name)) {
          const symbol = checker.getSymbolAtLocation(expression);
          const target =
            symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0
              ? checker.getAliasedSymbol(symbol)
              : symbol;
          // The projection sends the stored stage, and `moveStage` stores it: only acceptance may
          // name Done to either.
          if (
            (target?.name === "moveCard" || target?.name === "moveStage" || names.has(name)) &&
            !path.endsWith("/src/flow/accept.ts") &&
            !path.endsWith("/src/trackers/stage.ts")
          ) {
            const state = node.arguments[3];
            if (state !== undefined && canBeDone(checker.getTypeAtLocation(state)))
              errors.push(`${path}: Done-capable moveCard`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return errors;
}

test("only acceptance writes Done; tracker writes stay in the tracker layer", () => {
  const files = ts.sys.readDirectory(resolve(root, "src"), [".ts"]);
  const program = ts.createProgram(files, options);
  expect(
    violations(
      program,
      program.getSourceFiles().filter((f) => files.includes(f.fileName)),
    ),
  ).toEqual([]);
}, 15000);

test("compiler checks reject direct writes and both literal and variable Done bypasses", () => {
  const prefix = `import { moveCard } from "../trackers/cards.ts";
import type { DevdState, OpenState } from "../core/ids.ts";
declare const cache: Parameters<typeof moveCard>[0];
declare const open: Parameters<typeof moveCard>[1];
declare const card: Parameters<typeof moveCard>[2];`;
  const fixtures = new Map([
    [
      resolve(root, "src/tick/negative-fixture.ts"),
      `${prefix}
async function bypass() { await Promise.resolve().then(() => open.tracker.setState(card, "done")); }`,
    ],
    [
      resolve(root, "src/cli/negative-fixture.ts"),
      `${prefix}
async function bypass() { await moveCard(cache, open, card, "done"); }`,
    ],
    [
      resolve(root, "src/ship/negative-fixture.ts"),
      `${prefix}
async function bypass(s: DevdState, safe: OpenState) { await moveCard(cache, open, card, s); await moveCard(cache, open, card, safe); }`,
    ],
    [
      resolve(root, "src/cli/alias-fixture.ts"),
      `${prefix}
const move = moveCard;
async function bypass() { await move(cache, open, card, "done"); }`,
    ],
    [
      resolve(root, "src/cli/assignment-fixture.ts"),
      `${prefix}
let move: typeof moveCard;
move = moveCard;
async function bypass() { await move(cache, open, card, "done"); }`,
    ],
  ]);
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, language, onError, create) => {
    const source = fixtures.get(name);
    return source === undefined
      ? original(name, language, onError, create)
      : ts.createSourceFile(name, source, language, true);
  };
  const program = ts.createProgram([...fixtures.keys()], options, host);
  const files = [...fixtures.keys()].map((name) => {
    const file = program.getSourceFile(name);
    if (file === undefined) throw new Error("fixture missing");
    return file;
  });
  expect(violations(program, files).map((e) => e.split(": ").at(-1))).toEqual([
    "direct setState",
    "Done-capable moveCard",
    "Done-capable moveCard",
    "Done-capable moveCard",
    "Done-capable moveCard",
  ]);
}, 15000);
