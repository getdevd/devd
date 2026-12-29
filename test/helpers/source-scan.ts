/**
 * A syntax-level scan of TypeScript source for the boundary tests. It parses each file
 * with SWC, so a comment or a string that only looks like code never counts, and it
 * resolves the values that decide a boundary: a process start's argv[0], an import
 * specifier and every string a file can build. A value is followed through local
 * constants, aliases, constants imported from another scanned file (renamed or not),
 * template literals, `+` concatenation, array spreads and indexes, and object
 * properties. A start through a shell (`sh -c "codex exec"`) counts as a start of each
 * command in the shell text.
 *
 * Out of scope: values computed at run time (read from the environment, a file or a
 * function result). Those stay unresolved and are reported by their source shape,
 * such as `req.cmd`.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { parseSync } from "@swc/core";

export type SourceFile = { readonly rel: string; readonly text: string };

type Node = { readonly [key: string]: unknown };

function isNode(v: unknown): v is Node {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function kind(v: unknown): string {
  return isNode(v) && typeof v.type === "string" ? v.type : "";
}

function child(node: Node, key: string): Node | null {
  const v = node[key];
  return isNode(v) ? v : null;
}

function children(node: Node, key: string): Node[] {
  const v = node[key];
  return Array.isArray(v) ? v.filter(isNode) : [];
}

function text(node: Node | null, key: string): string | null {
  const v = node?.[key];
  return typeof v === "string" ? v : null;
}

function collect(root: unknown, out: Node[]): void {
  if (Array.isArray(root)) {
    for (const item of root) collect(item, out);
    return;
  }
  if (!isNode(root)) return;
  if (typeof root.type === "string") out.push(root);
  for (const [key, value] of Object.entries(root)) {
    if (key !== "span" && typeof value === "object") collect(value, out);
  }
}

/** Nodes by the tree they came from: a parsed file is walked once, however many scans use it. */
const walked = new WeakMap<object, Node[]>();

/** Every node under `root`, depth first. */
function walk(root: unknown): Node[] {
  if (typeof root !== "object" || root === null) return [];
  const known = walked.get(root);
  if (known !== undefined) return known;
  const out: Node[] = [];
  collect(root, out);
  walked.set(root, out);
  return out;
}

/** The name a property key or a member property has, when it is written statically. */
function keyName(key: Node | null): string | null {
  if (key === null) return null;
  if (kind(key) === "Identifier" || kind(key) === "StringLiteral") return text(key, "value");
  if (kind(key) === "Computed") return null;
  return null;
}

/** Wrappers that do not change a value: parentheses and type assertions. */
const TRANSPARENT = new Set([
  "ParenthesisExpression",
  "TsAsExpression",
  "TsConstAssertion",
  "TsSatisfiesExpression",
  "TsNonNullExpression",
  "TsTypeAssertion",
  "AwaitExpression",
]);

function unwrap(expr: Node | null): Node | null {
  let e = expr;
  while (e !== null && TRANSPARENT.has(kind(e))) e = child(e, "expression") ?? child(e, "argument");
  return e;
}

/** Shells whose `-c` text is a command line. */
const SHELLS = /(^|\/)(sh|bash|dash|zsh|ksh)$/;
/** A shell flag group that includes -c, such as `-c` or `-lc`. */
const SHELL_FLAG = /^-[a-z]*c[a-z]*$/;
const SPAWN = /^Bun\.spawn(Sync)?$/;

/** The first word of each simple command in a shell command line. */
function shellCommands(line: string): string[] {
  const words: string[] = [];
  for (const segment of line.split(/;|&&|\|\||\||&|\n|\$\(|`|\(|\)/)) {
    const tokens = segment
      .trim()
      .split(/\s+/)
      .filter((t) => t !== "");
    // Skip variable assignments and the builtins that run the next word.
    while (
      tokens.length > 0 &&
      (/^\w+=/.test(tokens[0] ?? "") ||
        ["exec", "command", "env", "nohup", "time", "then", "do", "else", "!"].includes(
          tokens[0] ?? "",
        ))
    ) {
      tokens.shift();
    }
    const first = tokens[0];
    if (first !== undefined) words.push(first.replace(/^["']|["']$/g, ""));
  }
  return words;
}

/** argv[0], then, for a shell started with `-c`, the first word of each command it runs. */
function withShell(argv0: string, args: readonly (string | null)[]): string[] {
  if (!SHELLS.test(argv0)) return [argv0];
  const out = [argv0];
  for (const [i, flag] of args.entries()) {
    const line = args[i + 1];
    if (flag !== null && SHELL_FLAG.test(flag) && typeof line === "string") {
      out.push(...shellCommands(line));
    }
  }
  return out;
}

type Parsed = {
  readonly rel: string;
  readonly body: unknown;
  /** Local name -> the expression it was declared with. */
  readonly decls: Map<string, Node>;
  /** Local name -> where it was imported from (a scanned file) and its exported name. */
  readonly imported: Map<string, { readonly from: string; readonly name: string }>;
  /** Exported name -> local name, for `export { a as b }`. */
  readonly exportAliases: Map<string, string>;
};

const MAX_DEPTH = 40;

/** Parsed files by path and text: each test adds a fixture to the same real tree. */
const parsedCache = new Map<string, Parsed>();

export class SourceScan {
  readonly #files = new Map<string, Parsed>();

  constructor(files: readonly SourceFile[]) {
    for (const f of files) {
      const key = `${f.rel}\0${f.text}`;
      const parsed = parsedCache.get(key) ?? this.#parse(f);
      parsedCache.set(key, parsed);
      this.#files.set(f.rel, parsed);
    }
  }

  /** Every .ts file under `dir` (relative to `root`), read from disk. */
  static read(root: string, dir: string): SourceFile[] {
    return readdirSync(join(root, dir), { withFileTypes: true, recursive: true })
      .filter((e) => e.isFile() && e.name.endsWith(".ts"))
      .map((e) => {
        const path = join(e.parentPath, e.name);
        return { rel: relative(root, path), text: readFileSync(path, "utf8") };
      });
  }

  get files(): string[] {
    return [...this.#files.keys()];
  }

  #parse(f: SourceFile): Parsed {
    const body = parseSync(f.text, { syntax: "typescript", comments: false }).body;
    const parsed: Parsed = {
      rel: f.rel,
      body,
      decls: new Map(),
      imported: new Map(),
      exportAliases: new Map(),
    };
    for (const node of walk(body)) {
      const type = kind(node);
      if (type === "VariableDeclarator") this.#declare(parsed, node);
      else if (type === "ImportDeclaration") this.#import(parsed, node);
      else if (type === "ExportNamedDeclaration") this.#exportAs(parsed, node);
    }
    return parsed;
  }

  /** Records `export { a as b }` (without a source module) as b -> a. */
  #exportAs(parsed: Parsed, node: Node): void {
    if (child(node, "source") !== null) return;
    for (const spec of children(node, "specifiers")) {
      const orig = text(child(spec, "orig"), "value");
      const exported = text(child(spec, "exported"), "value") ?? orig;
      if (orig !== null && exported !== null) parsed.exportAliases.set(exported, orig);
    }
  }

  #declare(parsed: Parsed, node: Node): void {
    const id = child(node, "id");
    const name = kind(id) === "Identifier" ? text(id, "value") : null;
    const init = child(node, "init");
    if (name !== null && init !== null) parsed.decls.set(name, init);
  }

  #import(parsed: Parsed, node: Node): void {
    const from = this.#resolveModule(parsed.rel, text(child(node, "source"), "value") ?? "");
    if (from === null) return;
    for (const spec of children(node, "specifiers")) {
      const local = text(child(spec, "local"), "value");
      const name = text(child(spec, "imported"), "value") ?? local;
      if (local !== null && name !== null) parsed.imported.set(local, { from, name });
    }
  }

  /** A relative specifier as a scanned file's path, or null for a package. */
  #resolveModule(fromRel: string, spec: string): string | null {
    if (!spec.startsWith(".")) return null;
    const path = normalize(join(dirname(fromRel), spec));
    return path.endsWith(".ts") ? path : `${path}.ts`;
  }

  /** The expression a name stands for in a file, following imports into other files. */
  #binding(file: Parsed, name: string, depth: number): { file: Parsed; expr: Node } | null {
    if (depth > MAX_DEPTH) return null;
    const local = file.decls.get(name);
    if (local !== undefined) return { file, expr: local };
    const imp = file.imported.get(name);
    const target = imp === undefined ? undefined : this.#files.get(imp.from);
    if (imp === undefined || target === undefined) return null;
    const exported = target.exportAliases.get(imp.name) ?? imp.name;
    return this.#binding(target, exported, depth + 1);
  }

  /** An expression's value when it is an array, element by element. */
  #array(file: Parsed, expr: Node | null, depth: number): (string | null)[] | null {
    const e = unwrap(expr);
    if (e === null || depth > MAX_DEPTH) return null;
    if (kind(e) === "Identifier") {
      const b = this.#binding(file, text(e, "value") ?? "", depth + 1);
      return b === null ? null : this.#array(b.file, b.expr, depth + 1);
    }
    if (kind(e) !== "ArrayExpression") return null;
    const out: (string | null)[] = [];
    for (const el of children(e, "elements")) {
      const value = child(el, "expression");
      if (el.spread !== null && el.spread !== undefined) {
        out.push(...(this.#array(file, value, depth + 1) ?? [null]));
      } else out.push(this.#string(file, value, depth + 1));
    }
    return out;
  }

  /** The object literal an expression stands for, if any. */
  #object(file: Parsed, expr: Node | null, depth: number): { file: Parsed; obj: Node } | null {
    const e = unwrap(expr);
    if (e === null || depth > MAX_DEPTH) return null;
    if (kind(e) === "ObjectExpression") return { file, obj: e };
    if (kind(e) === "Identifier") {
      const b = this.#binding(file, text(e, "value") ?? "", depth + 1);
      return b === null ? null : this.#object(b.file, b.expr, depth + 1);
    }
    return null;
  }

  /** The value of `name` in an object literal, following shorthand properties. */
  #property(obj: Node, name: string): Node | null {
    for (const p of children(obj, "properties")) {
      if (kind(p) === "Identifier" && text(p, "value") === name) return p;
      if (kind(p) === "KeyValueProperty" && keyName(child(p, "key")) === name) {
        return child(p, "value");
      }
    }
    return null;
  }

  /** An expression's string value, or null when it is not known from the source. */
  #string(file: Parsed, expr: Node | null, depth: number): string | null {
    const e = unwrap(expr);
    if (e === null || depth > MAX_DEPTH) return null;
    switch (kind(e)) {
      case "StringLiteral":
        return text(e, "value");
      case "TemplateLiteral":
        return this.#template(file, e, depth);
      case "BinaryExpression": {
        if (text(e, "operator") !== "+") return null;
        const left = this.#string(file, child(e, "left"), depth + 1);
        const right = this.#string(file, child(e, "right"), depth + 1);
        return left === null || right === null ? null : left + right;
      }
      case "Identifier": {
        const b = this.#binding(file, text(e, "value") ?? "", depth + 1);
        return b === null ? null : this.#string(b.file, b.expr, depth + 1);
      }
      case "MemberExpression":
        return this.#member(file, e, depth);
      default:
        return null;
    }
  }

  #template(file: Parsed, e: Node, depth: number): string | null {
    const exprs = children(e, "expressions");
    let out = "";
    for (const [i, quasi] of children(e, "quasis").entries()) {
      out += text(quasi, "cooked") ?? "";
      const part = exprs[i];
      if (part === undefined) continue;
      const value = this.#string(file, part, depth + 1);
      if (value === null) return null;
      out += value;
    }
    return out;
  }

  /** `obj.name` of an object constant, or `arr[n]` of an array constant. */
  #member(file: Parsed, e: Node, depth: number): string | null {
    const prop = child(e, "property");
    if (prop !== null && kind(prop) === "Computed") {
      const index = unwrap(child(prop, "expression"));
      const at = index?.value;
      const arr = this.#array(file, child(e, "object"), depth + 1);
      return arr !== null && typeof at === "number" ? (arr[at] ?? null) : null;
    }
    const name = keyName(prop);
    const o = this.#object(file, child(e, "object"), depth + 1);
    if (o === null || name === null) return null;
    return this.#string(o.file, this.#property(o.obj, name), depth + 1);
  }

  /** The first element of an array literal, unless it is a spread. */
  #firstElement(expr: Node | null): Node | null {
    const e = unwrap(expr);
    const first = e === null ? undefined : children(e, "elements")[0];
    return first === undefined || (first.spread !== null && first.spread !== undefined)
      ? null
      : child(first, "expression");
  }

  /** How an unresolved expression is written, such as `req.cmd`. */
  #shape(expr: Node | null): string {
    const e = unwrap(expr);
    if (e === null) return "<none>";
    if (kind(e) === "Identifier") return text(e, "value") ?? "<?>";
    if (kind(e) === "MemberExpression") {
      return `${this.#shape(child(e, "object"))}.${keyName(child(e, "property")) ?? "[]"}`;
    }
    return `<${kind(e)}>`;
  }

  #file(rel: string): Parsed {
    const f = this.#files.get(rel);
    if (f === undefined) throw new Error(`source scan: ${rel} was not scanned`);
    return f;
  }

  /**
   * The argv[0] of every process start in a file: the `cmd` of each object that has
   * one (a run() request) and the first element of each Bun.spawn array. A shell start
   * with `-c` adds the first word of each command in its text.
   */
  starts(rel: string): string[] {
    const file = this.#file(rel);
    const out: string[] = [];
    for (const node of walk(file.body)) {
      if (kind(node) === "ObjectExpression") out.push(...this.#requestStart(file, node));
      else if (kind(node) === "CallExpression") out.push(...this.#spawnStart(file, node));
    }
    return out;
  }

  /** The start an object with a `cmd` (a run() request) makes, if it has one. */
  #requestStart(file: Parsed, node: Node): string[] {
    const cmd = this.#property(node, "cmd");
    if (cmd === null) return [];
    const args = this.#array(file, this.#property(node, "args"), 0) ?? [];
    return withShell(this.#string(file, cmd, 0) ?? this.#shape(cmd), args);
  }

  /** The start a Bun.spawn call makes, if the call is one. */
  #spawnStart(file: Parsed, node: Node): string[] {
    if (!SPAWN.test(this.#shape(child(node, "callee")))) return [];
    const first = child(children(node, "arguments")[0] ?? {}, "expression");
    const argv = this.#array(file, first, 0);
    if (argv === null) return [this.#shape(first)];
    return withShell(argv[0] ?? this.#shape(this.#firstElement(first)), argv.slice(1));
  }

  /** Every module a file loads: static imports, re-exports, import() and require(). */
  imports(rel: string): string[] {
    const file = this.#file(rel);
    const out: string[] = [];
    for (const node of walk(file.body)) {
      const type = kind(node);
      if (
        type === "ImportDeclaration" ||
        type === "ExportAllDeclaration" ||
        (type === "ExportNamedDeclaration" && child(node, "source") !== null)
      ) {
        out.push(text(child(node, "source"), "value") ?? "");
      } else if (type === "CallExpression") {
        const callee = child(node, "callee");
        const dynamic = kind(callee) === "Import";
        const required = kind(callee) === "Identifier" && text(callee, "value") === "require";
        if (dynamic || required) {
          const arg = child(children(node, "arguments")[0] ?? {}, "expression");
          out.push(this.#string(file, arg, 0) ?? `<${this.#shape(arg)}>`);
        }
      }
    }
    return out;
  }

  /** Every string value a file writes or builds from known parts, in source order. */
  strings(rel: string): string[] {
    const file = this.#file(rel);
    const out: string[] = [];
    for (const node of walk(file.body)) {
      const type = kind(node);
      if (type === "StringLiteral" || type === "TemplateLiteral" || type === "BinaryExpression") {
        const value = this.#string(file, node, 0);
        if (value !== null) out.push(value);
      }
    }
    return out;
  }

  /** Every array literal in a file, with each element's string value (null: unknown). */
  arrays(rel: string): (string | null)[][] {
    const file = this.#file(rel);
    const out: (string | null)[][] = [];
    for (const node of walk(file.body)) {
      if (kind(node) === "ArrayExpression") out.push(this.#array(file, node, 0) ?? []);
    }
    return out;
  }

  /** The callee of every call in a file, written as a dotted name (`runner.start`). */
  calls(rel: string): string[] {
    const file = this.#file(rel);
    const out: string[] = [];
    for (const node of walk(file.body)) {
      if (kind(node) === "CallExpression") out.push(this.#shape(child(node, "callee")));
    }
    return out;
  }
}
