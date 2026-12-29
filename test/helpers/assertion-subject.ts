/**
 * Tells what each assertion of a test file verifies. An assertion is about a named file when the
 * value it checks comes, by the declarations of the file, from that file: an import of it, a
 * path or name of it in a literal, or a helper that the test imports and that names it.
 *
 * It follows names through declarations, assignments and function bodies, one file at a time.
 * Scopes are not told apart: a name that one declaration ties to the file is tied everywhere.
 */
import { parseSync } from "@swc/core";

type Node = Record<string, unknown>;

export type Assertions = {
  /** Assertions on a value that comes from one of the files. */
  readonly about: number;
  /** The text of the argument of each other assertion, cut short. */
  readonly other: readonly string[];
};

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null;

/** Calls `f` on every node of the tree under `root`, root first. */
function visit(root: unknown, f: (n: Node) => void): void {
  if (Array.isArray(root)) {
    for (const x of root) visit(x, f);
    return;
  }
  if (!isNode(root)) return;
  f(root);
  for (const v of Object.values(root)) visit(v, f);
}

const kindOf = (n: Node): string => (typeof n.type === "string" ? n.type : "");

/** The names that a binding pattern declares. */
function names(pattern: unknown): string[] {
  const out: string[] = [];
  visit(pattern, (n) => {
    if (kindOf(n) === "Identifier" && typeof n.value === "string") out.push(n.value);
  });
  return out;
}

/** The strings of the literals and the names of the identifiers under a node. */
function tokens(root: unknown): { literals: string[]; idents: string[] } {
  const literals: string[] = [];
  const idents: string[] = [];
  visit(root, (n) => {
    const k = kindOf(n);
    if (k === "StringLiteral" && typeof n.value === "string") literals.push(n.value);
    if (k === "TemplateElement") {
      const cooked = n.cooked;
      literals.push(typeof cooked === "string" ? cooked : String(n.raw ?? ""));
    }
    if (k === "Identifier" && typeof n.value === "string") idents.push(n.value);
  });
  return { literals, idents };
}

const child = (n: Node, key: string): Node | undefined => {
  const v = n[key];
  return isNode(v) ? v : undefined;
};

const list = (n: Node, key: string): Node[] => {
  const v = n[key];
  return Array.isArray(v) ? v.filter(isNode) : [];
};

type Declaration = { names: string[]; body: unknown };

/** A lexical scope: the names it declares, which of them come from a file, and its bindings. */
type Scope = {
  readonly parent: Scope | undefined;
  readonly declared: Set<string>;
  readonly tied: Set<string>;
  readonly decls: Declaration[];
};

const SCOPE_KINDS = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
  "BlockStatement",
  "ClassMethod",
  "Constructor",
]);

const newScope = (parent: Scope | undefined): Scope => ({
  parent,
  declared: new Set(),
  tied: new Set(),
  decls: [],
});

/** The scope that declares `name`, looking outward from `from`; the outermost when none does. */
function owner(from: Scope, name: string): Scope {
  let s: Scope = from;
  for (;;) {
    if (s.declared.has(name) || s.parent === undefined) return s;
    s = s.parent;
  }
}

/** The names that an import of a file declares, when `named` accepts the file or its text. */
function importedNames(
  n: Node,
  named: (text: string) => boolean,
  helper: (specifier: string) => string | undefined,
): string[] {
  const spec = child(n, "source")?.value;
  if (typeof spec !== "string") return [];
  const text = spec.startsWith(".") ? helper(spec) : undefined;
  if (!named(spec) && !(text !== undefined && named(text))) return [];
  return list(n, "specifiers").flatMap((s) => names(s.local ?? s));
}

/** What a node declares or assigns: its names, the tree that gives the value, and whether it declares. */
function declarationOf(n: Node): (Declaration & { declares: boolean }) | undefined {
  switch (kindOf(n)) {
    case "VariableDeclarator":
      return { names: names(n.id), body: n.init, declares: true };
    case "FunctionDeclaration":
      return { names: names(n.identifier), body: n.body, declares: true };
    case "AssignmentExpression":
      return { names: names(n.left), body: n.right, declares: false };
    default:
      return undefined;
  }
}

type Call = { scope: Scope; arg: unknown };

type Trace = {
  readonly root: Scope;
  readonly scopes: Scope[];
  readonly calls: Call[];
  /** The scope that each function or block node opens. */
  readonly opened: WeakMap<Node, Scope>;
  readonly named: (text: string) => boolean;
  readonly helper: (specifier: string) => string | undefined;
};

/** Opens the scope that a function or block node makes, with its parameters declared. */
function openScope(node: Node, scope: Scope, trace: Trace): Scope {
  if (!SCOPE_KINDS.has(kindOf(node))) return scope;
  const here = newScope(scope);
  trace.scopes.push(here);
  trace.opened.set(node, here);
  // The body of a function is read from the scope of its parameters.
  const body = child(node, "body");
  if (body !== undefined && !trace.opened.has(body)) trace.opened.set(body, here);
  for (const x of names(node.params)) here.declared.add(x);
  return here;
}

/** Records the names that an import of a removed file ties, in the module scope. */
function noteImport(node: Node, trace: Trace): void {
  if (kindOf(node) !== "ImportDeclaration") return;
  for (const x of importedNames(node, trace.named, trace.helper)) {
    trace.root.declared.add(x);
    trace.root.tied.add(x);
  }
}

/** Records a declaration or an assignment in the scope that holds it. */
function noteDeclaration(node: Node, scope: Scope): void {
  const d = declarationOf(node);
  if (d === undefined) return;
  for (const x of d.names) (d.declares ? scope : owner(scope, x)).declared.add(x);
  scope.decls.push({ names: d.names, body: d.body });
}

/** Records an `expect(...)` call with the scope it stands in. */
function noteCall(node: Node, scope: Scope, trace: Trace): void {
  const callee = kindOf(node) === "CallExpression" ? child(node, "callee") : undefined;
  if (callee === undefined || kindOf(callee) !== "Identifier" || callee.value !== "expect") return;
  trace.calls.push({ scope, arg: list(node, "arguments")[0]?.expression });
}

function walk(node: unknown, scope: Scope, trace: Trace): void {
  if (Array.isArray(node)) {
    for (const x of node) walk(x, scope, trace);
    return;
  }
  if (!isNode(node)) return;
  const here = openScope(node, scope, trace);
  noteImport(node, trace);
  noteDeclaration(node, scope);
  noteCall(node, here, trace);
  for (const v of Object.values(node)) walk(v, here, trace);
}

/**
 * True when the tree holds a literal that names a file, or a name that its own scope ties to
 * one. A name inside a function is resolved from that function's scope, so a parameter that
 * shadows an import does not take the origin of the import.
 */
function reachesFile(body: unknown, from: Scope, trace: Trace): boolean {
  const look = (node: unknown, scope: Scope): boolean => {
    if (Array.isArray(node)) return node.some((x) => look(x, scope));
    if (!isNode(node)) return false;
    const here = trace.opened.get(node) ?? scope;
    const k = kindOf(node);
    if (k === "StringLiteral" && typeof node.value === "string" && trace.named(node.value))
      return true;
    if (k === "TemplateElement" && trace.named(String(node.cooked ?? node.raw ?? ""))) return true;
    if (k === "Identifier" && typeof node.value === "string")
      return owner(here, node.value).tied.has(node.value);
    return Object.values(node).some((v) => look(v, here));
  };
  return look(body, from);
}

/** Ties the names of one declaration whose value reaches a file; true when a name is new. */
function tie(sc: Scope, d: Declaration, trace: Trace): boolean {
  if (!reachesFile(d.body, sc, trace)) return false;
  let grew = false;
  for (const x of d.names) {
    const home = owner(sc, x);
    grew = grew || !home.tied.has(x);
    home.tied.add(x);
  }
  return grew;
}

/** Ties the names of each declaration whose value reaches a file, until nothing changes. */
function spread(trace: Trace): void {
  for (let round = 0; round < 12; round++) {
    const results = trace.scopes.flatMap((sc) => sc.decls.map((d) => tie(sc, d, trace)));
    if (!results.some(Boolean)) return;
  }
}

/**
 * The assertions of `source`, split by whether their value comes from a file that `named`
 * accepts. A name is tied to a file only in the scope that declares it, so a result variable that
 * two tests both declare is judged in each test on its own. `helper` gives the text of a file
 * that `source` imports by a relative path, or undefined when it cannot be read. An assertion
 * whose origin cannot be traced to a file counts as `other`, and needs a named reason.
 */
export function assertionsAbout(
  source: string,
  named: (text: string) => boolean,
  helper: (specifier: string) => string | undefined,
): Assertions {
  const ast: unknown = parseSync(source, { syntax: "typescript", target: "es2022" });
  const root = newScope(undefined);
  const trace: Trace = { root, scopes: [root], calls: [], opened: new WeakMap(), named, helper };
  walk(ast, root, trace);
  spread(trace);
  let about = 0;
  const other: string[] = [];
  for (const c of trace.calls) {
    if (reachesFile(c.arg, c.scope, trace)) about++;
    else other.push(tokens(c.arg).idents.slice(0, 4).join(".") || "a literal");
  }
  return { about, other };
}
