/**
 * Finds the send sites of `src` by a search of the source: every call of a store send, of the
 * tick's tell seam or of a wrapper that takes a kind, with the kinds its arguments hold. A site is
 * named `<file>:<function that holds the call>:<kinds>`, so a moved line does not rename it.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import { MESSAGE_KINDS } from "../../src/core/message-kinds.ts";
import { REPO_ROOT } from "./paths.ts";

const SRC = join(REPO_ROOT, "src");
const KINDS: readonly string[] = MESSAGE_KINDS;

/** The functions that send a kind or a person's text, by the name of the function a call runs. */
const SENDS = new Set([
  "addMessage",
  "addDevdMessage",
  "sendOnce",
  "addMessageWithEvent",
  "supersedeDigest",
  "type:TellFn",
  "type:tell",
]);

export type SendSite = { id: string; file: string; kinds: string[] };

let unnamed: string[] = [];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

let program: ts.Program | null = null;

/** The program of `src`, built once in a process: each call resolves to the function it runs. */
export function srcProgram(): ts.Program {
  program ??= openProgram();
  return program;
}

function openProgram(): ts.Program {
  const cfg = ts.getParsedCommandLineOfConfigFile(
    join(REPO_ROOT, "tsconfig.json"),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
      },
    },
  );
  if (cfg === undefined) throw new Error("no tsconfig");
  return ts.createProgram(sourceFiles(SRC), cfg.options);
}

/** The name of the function a call runs: a method, a function, or the alias of a function type. */
export function targetName(checker: ts.TypeChecker, call: ts.CallExpression): string | null {
  const decl = checker.getResolvedSignature(call)?.declaration;
  if (decl === undefined) return null;
  if (ts.isFunctionTypeNode(decl)) {
    const parent = decl.parent;
    if (ts.isTypeAliasDeclaration(parent) || ts.isPropertySignature(parent))
      return `type:${parent.name.getText()}`;
    return null;
  }
  if (
    !ts.isMethodDeclaration(decl) &&
    !ts.isFunctionDeclaration(decl) &&
    !ts.isMethodSignature(decl)
  )
    return null;
  return decl.name !== undefined && ts.isIdentifier(decl.name) ? decl.name.text : null;
}

/**
 * True when the function a call runs has a parameter typed as a kind, or an object parameter with
 * a `kind` property typed as a kind: a wrapper of a send.
 */
function takesKind(checker: ts.TypeChecker, c: ts.CallExpression): boolean {
  const decl = checker.getResolvedSignature(c)?.declaration;
  if (decl === undefined) return false;
  return decl.parameters.some((p) => {
    if (!ts.isParameter(p)) return false;
    if (p.type?.getText() === "MessageKind") return true;
    const prop = checker.getTypeAtLocation(p).getProperty("kind");
    if (prop === undefined) return false;
    const held = kindsOfType(checker, checker.getTypeOfSymbol(prop), 1);
    return held !== null && held.size === KINDS.length;
  });
}

/** The kinds a type holds: every constituent a literal of the list, or an object whose `kind` is. */
export function kindsOfType(checker: ts.TypeChecker, t: ts.Type, depth = 0): Set<string> | null {
  if (t.isUnion()) {
    const all = new Set<string>();
    for (const u of t.types) {
      const k = kindsOfType(checker, u, depth);
      if (k === null) return null;
      for (const x of k) all.add(x);
    }
    return all;
  }
  if (t.isStringLiteral()) return KINDS.includes(t.value) ? new Set([t.value]) : null;
  const prop = depth === 0 ? t.getProperty("kind") : undefined;
  if (prop?.valueDeclaration === undefined && prop?.declarations === undefined) return null;
  return kindsOfType(checker, checker.getTypeOfSymbol(prop), 1);
}

/** The kinds the arguments of a send name; empty when it only passes a kind on. */
function kindsAtSend(checker: ts.TypeChecker, c: ts.CallExpression): string[] {
  const found = new Set<string>();
  for (const arg of c.arguments) {
    const k = kindsOfType(checker, checker.getTypeAtLocation(arg));
    // The whole list is a kind a wrapper passes on, and names no one kind.
    if (k !== null && k.size < KINDS.length) for (const x of k) found.add(x);
  }
  return [...found].sort();
}

/** The name of the function that holds `node`: a method, a function, or a variable it is set to. */
function holder(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
    if ((ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) && n.name !== undefined)
      return n.name.getText();
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent))
      return n.parent.name.getText();
  }
  return "module";
}

let cached: SendSite[] | null = null;

/** The next id of `base`: the base itself, then `base#2`, `base#3` for a repeated call. */
function nextId(counts: Map<string, number>, base: string): string {
  const seen = counts.get(base) ?? 0;
  counts.set(base, seen + 1);
  return seen === 0 ? base : `${base}#${seen + 1}`;
}

/** The kinds a send call names, or null when the call is not a send. */
function sendKinds(checker: ts.TypeChecker, n: ts.Node): string[] | null {
  if (!ts.isCallExpression(n)) return null;
  const target = targetName(checker, n);
  if (target === null || !(SENDS.has(target) || takesKind(checker, n))) return null;
  return kindsAtSend(checker, n);
}

/** Every send site of `src` that names a kind, once per `<file>:<function>:<kinds>`. */
export function findSendSites(): SendSite[] {
  if (cached !== null) return cached;
  const program = srcProgram();
  const checker = program.getTypeChecker();
  const sites = new Map<string, SendSite>();
  const counts = new Map<string, number>();
  const unnamedCounts = new Map<string, number>();
  const found: string[] = [];
  for (const sf of program.getSourceFiles()) {
    if (!sf.fileName.startsWith(`${SRC}/`)) continue;
    const file = sf.fileName.slice(SRC.length + 1);
    if (file === "core/message-routes.ts" || file === "core/wake-cause.ts") continue;
    const visit = (n: ts.Node) => {
      const kinds = sendKinds(checker, n);
      if (kinds !== null && kinds.length === 0) {
        // The kind is passed on or computed: the call names no kind of its own.
        found.push(nextId(unnamedCounts, `${file}:${holder(n)}`));
      } else if (kinds !== null) {
        // A second call of the same function with the same kinds is a site of its own.
        const id = nextId(counts, `${file}:${holder(n)}:${kinds.join(",")}`);
        sites.set(id, { id, file, kinds });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  unnamed = found.sort();
  cached = [...sites.values()].sort((a, b) => a.id.localeCompare(b.id));
  return cached;
}

/** The send calls whose arguments name no kind: they pass a kind on, or compute it. Sorted. */
export function findUnnamedSends(): string[] {
  findSendSites();
  return unnamed;
}
