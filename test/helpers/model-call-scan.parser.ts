import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync } from "oxc-parser";

/** The literals that carry a schema to a provider process. */
const SCHEMA_FLAGS = new Set(["--output-schema", "--json-schema"]);

/** One call site of the inventory boundary. */
export type ModelCallSite = { readonly id: string; readonly line: number };

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts") && !/\.test\.ts$/.test(e.name))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

type Any = { type: string; [key: string]: unknown };

function isNode(value: unknown): value is Any {
  return typeof value === "object" && value !== null && typeof (value as Any).type === "string";
}

function keyName(key: unknown): string | null {
  if (!isNode(key)) return null;
  if (key.type === "Identifier") return key.name as string;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
}

/** The name a function node has: its own, or the variable, property or method it is bound to. */
function functionName(node: Any, parent: Any | undefined): string | null {
  if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") {
    const own = keyName(node.id);
    if (own !== null) return own;
  }
  if (parent === undefined) return null;
  if (parent.type === "VariableDeclarator" && parent.init === node) return keyName(parent.id);
  if ((parent.type === "Property" || parent.type === "MethodDefinition") && parent.value === node)
    return keyName(parent.key);
  if (parent.type === "PropertyDefinition" && parent.value === node) return keyName(parent.key);
  return null;
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function isMatch(node: Any): boolean {
  if (node.type === "Literal")
    return typeof node.value === "string" && SCHEMA_FLAGS.has(node.value);
  if (node.type === "TemplateLiteral") {
    const quasis = Array.isArray(node.quasis) ? node.quasis : [];
    const only = quasis.length === 1 && isNode(quasis[0]) ? quasis[0] : undefined;
    const value =
      typeof only?.value === "object" && only.value !== null
        ? Reflect.get(only.value, "cooked")
        : undefined;
    return typeof value === "string" && SCHEMA_FLAGS.has(value);
  }
  return false;
}

/** The child nodes of a node, in key order. */
function childrenOf(node: Any): Any[] {
  return Object.values(node).flatMap((v) => (Array.isArray(v) ? v : [v]).filter(isNode));
}

type Range = { start: number; end: number; name: string };

/** The matches of one file, with the function each sits in, in source order. */
function matchesOf(path: string, text: string): { start: number; fn: string }[] {
  const parsed = parseSync(path, text);
  if (parsed.errors.length > 0) throw new Error(`${path}: cannot parse`);
  const ranges: Range[] = [];
  const flags: number[] = [];
  const visit = (node: Any, parent: Any | undefined): void => {
    const name = FUNCTIONS.has(node.type) ? functionName(node, parent) : null;
    if (name !== null) ranges.push({ start: Number(node.start), end: Number(node.end), name });
    if (isMatch(node)) flags.push(Number(node.start));
    for (const child of childrenOf(node)) visit(child, node);
  };
  visit(parsed.program as unknown as Any, undefined);
  // Every textual `.once(` counts, in code, comments and strings alike (decision D3).
  const textual = [...text.matchAll(/\.once\(/g)].map((m) => m.index);
  const inner = (at: number) =>
    ranges.filter((r) => r.start <= at && at < r.end).sort((x, y) => y.start - x.start)[0]?.name ??
    "<module>";
  return [...flags, ...textual].sort((a, b) => a - b).map((start) => ({ start, fn: inner(start) }));
}

/**
 * Every `.once(` call and every `--output-schema` / `--json-schema` literal in the non-test
 * `.ts` files under each `dirs` entry (relative to `root`), with the id
 * `<file>:<function>#<n>`. `<function>` is the innermost function around the match that has a
 * name (its own, or the variable, property or method it is bound to), else `<module>`. `<n>`
 * counts the matches in that function from 1, in source order. Reads files only.
 */
export function scanModelCalls(root: string, dirs: readonly string[]): ModelCallSite[] {
  const sites: ModelCallSite[] = [];
  for (const dir of dirs) {
    for (const path of sourceFiles(join(root, dir))) {
      const file = relative(root, path).split("\\").join("/");
      const text = readFileSync(path, "utf8");
      const counts = new Map<string, number>();
      for (const { start, fn } of matchesOf(path, text)) {
        const n = (counts.get(fn) ?? 0) + 1;
        counts.set(fn, n);
        const line = text.slice(0, start).split("\n").length;
        sites.push({ id: `${file}:${fn}#${n}`, line });
      }
    }
  }
  return sites;
}
