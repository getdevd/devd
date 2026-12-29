import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "@typescript/typescript6";

const root = resolve(import.meta.dir, "../../..");
const guarded = new Set(["resumeSessionLocked", "autoResume", "spawnSession"]);
const allowed: Record<string, readonly string[]> = {
  "src/sessions/lifecycle.ts": ["resumeSession", "resumeStalled", "restartChiefOfStaff"],
  "src/tick/rules.ts": ["resumeStep"],
  "src/tick/context-limit.ts": ["restart"],
  "src/cli/spawn.ts": ["spawnCommand"],
  "src/cli/worker.ts": ["workerCommand"],
};
const admission = new Set([
  "admit",
  "resumeAdmission",
  "spawnAdmission",
  "settleRunning",
  "prepareResume",
]);
const effects = new Set([
  ...guarded,
  "wakeForRow",
  "wakeForRowDetailed",
  "wakeAuto",
  "wakeMachine",
  "restartWithSlot",
  "restartOnSomeHost",
]);

function callCandidate(expr: ts.Expression, aliases: Map<string, string>): string | undefined {
  let name = ts.isPropertyAccessExpression(expr)
    ? expr.name.text
    : ts.isIdentifier(expr)
      ? expr.text
      : undefined;
  const seen = new Set<string>();
  while (name && aliases.has(name) && !seen.has(name)) {
    seen.add(name);
    name = aliases.get(name);
  }
  return name;
}

type Call = { name: string; at: number; node: ts.CallExpression };
type FunctionCalls = { name: string; calls: Call[] };
const policyCalls = new Set([
  "prepareAdmittedStart",
  "refuseCard",
  "engineerStart",
  "issueLeadPolicy",
]);
function functions(file: ts.SourceFile, checker?: ts.TypeChecker): FunctionCalls[] {
  const found: FunctionCalls[] = [];
  const aliases = new Map<string, string>();
  const collect = (node: ts.Node) => {
    if (ts.isImportSpecifier(node))
      aliases.set(node.name.text, node.propertyName?.text ?? node.name.text);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isIdentifier(node.initializer)
    )
      aliases.set(node.name.text, node.initializer.text);
    ts.forEachChild(node, collect);
  };
  collect(file);
  const nameOf = (expr: ts.Expression): string | undefined => {
    const candidate = callCandidate(expr, aliases);
    if (
      !candidate ||
      (!effects.has(candidate) && !admission.has(candidate) && !policyCalls.has(candidate))
    )
      return undefined;
    const symbol = checker?.getSymbolAtLocation(
      ts.isPropertyAccessExpression(expr) ? expr.name : expr,
    );
    const resolved =
      symbol && symbol.flags & ts.SymbolFlags.Alias ? checker?.getAliasedSymbol(symbol) : symbol;
    let name = resolved?.name ?? (ts.isIdentifier(expr) ? expr.text : undefined);
    const seen = new Set<string>();
    while (name && aliases.has(name) && !seen.has(name)) {
      seen.add(name);
      name = aliases.get(name);
    }
    return name;
  };
  const visit = (node: ts.Node) => {
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)) &&
      node.body
    ) {
      const own = "name" in node ? node.name?.getText(file) : undefined;
      const name =
        own ??
        (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(file) : "<anonymous>");
      const calls: FunctionCalls["calls"] = [];
      const body = (child: ts.Node) => {
        if (child !== node.body && ts.isFunctionLike(child)) return;
        if (ts.isCallExpression(child)) {
          const name = nameOf(child.expression);
          if (name) calls.push({ name, at: child.pos, node: child });
        }
        ts.forEachChild(child, body);
      };
      body(node.body);
      found.push({ name, calls });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Compiler-AST call order supplements runtime tests; it does not prove refusal handling. */
function orderErrors(fn: FunctionCalls, delegated?: Call): string[] {
  if (fn.name === "resumeStalled") {
    const delegated = fn.calls.find((c) => c.name === "autoResume");
    return !delegated
      ? ["resumeStalled: missing delegation"]
      : fn.calls
          .filter((c) => effects.has(c.name) && c.at < delegated.at)
          .map((c) => `resumeStalled: ${c.name} before admission`);
  }
  const guard = delegated ?? fn.calls.find((c) => admission.has(c.name));
  const errors = guard ? [] : [`${fn.name}: missing admission`];
  for (const call of fn.calls)
    if (effects.has(call.name) && (!guard || call.at < guard.at))
      errors.push(`${fn.name}: ${call.name} before admission`);
  return errors;
}

/** The next statement must return on refusal, rather than merely call a guard. */
function checkedEnd(
  call: Call | undefined,
  file: ts.SourceFile,
  kind: "ok" | "refusal" | "null",
): number | undefined {
  if (call === undefined) return undefined;
  const awaited = ts.isAwaitExpression(call.node.parent);
  if (kind !== "null" && !awaited) return undefined;
  const binding = awaited ? call.node.parent.parent : call.node.parent;
  if (!ts.isVariableDeclaration(binding) || !ts.isIdentifier(binding.name)) return undefined;
  const statement = binding.parent.parent;
  if (!ts.isVariableStatement(statement) || !ts.isBlock(statement.parent)) return undefined;
  const next = statement.parent.statements[statement.parent.statements.indexOf(statement) + 1];
  if (next === undefined || !ts.isIfStatement(next)) return undefined;
  const name = binding.name.text;
  const condition = {
    ok: `!${name}.ok`,
    refusal: `${name}.refusal!==null`,
    null: `${name}!==null`,
  }[kind];
  const branch = ts.isBlock(next.thenStatement)
    ? next.thenStatement.statements.at(-1)
    : next.thenStatement;
  return next.expression.getText(file).replace(/\s/g, "") === condition &&
    branch !== undefined &&
    ts.isReturnStatement(branch)
    ? next.end
    : undefined;
}

function spawnChainErrors(
  path: string,
  file: ts.SourceFile,
  entry: FunctionCalls,
  delegated: Call,
  all: FunctionCalls[],
): string[] {
  if (path !== "src/cli/spawn.ts" || entry.name !== "spawnCommand")
    return [`${entry.name}: forbidden prepareAdmittedStart`];
  const checked = checkedEnd(delegated, file, "ok");
  const helper = all.find((fn) => fn.name === "prepareAdmittedStart");
  if (checked === undefined || entry.calls.some((c) => effects.has(c.name) && c.at < checked))
    return ["spawnCommand: delegated admission must be awaited and refused before effects"];
  if (helper === undefined) return ["spawnCommand: missing admission helper"];
  const ready = checkedEnd(
    helper.calls.find((c) => c.name === "refuseCard"),
    file,
    "refusal",
  );
  const admission = helper.calls.find((c) => c.name === "spawnAdmission");
  const admitted = checkedEnd(admission, file, "null");
  const captures = helper.calls.filter(
    (c) =>
      c.name === "issueLeadPolicy" || (c.name === "engineerStart" && c.node.arguments.length > 5),
  );
  if (
    ready === undefined ||
    admission === undefined ||
    admitted === undefined ||
    ready > admission.at
  )
    return ["prepareAdmittedStart: shared readiness and admission must refuse in order"];
  if (
    captures.length === 0 ||
    captures.some((c) => c.at < admitted) ||
    helper.calls.some((c) => effects.has(c.name) && c.at < admitted)
  )
    return ["prepareAdmittedStart: policy capture and effects must follow checked admission"];
  return [];
}
function requiresAdmission(path: string, name: string): boolean {
  return (
    (allowed[path] ?? []).includes(name) ||
    (path === "src/cli/spawn.ts" && name === "prepareAdmittedStart") ||
    (path === "src/sessions/lifecycle.ts" && ["autoResume", "resumeSessionLocked"].includes(name))
  );
}

function violations(
  path: string,
  source: string,
  checked?: { file: ts.SourceFile; checker: ts.TypeChecker },
): string[] {
  const file = checked?.file ?? ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];
  const all = functions(file, checked?.checker);
  for (const fn of all) {
    for (const call of fn.calls)
      if (guarded.has(call.name) && !(allowed[path] ?? []).includes(fn.name))
        errors.push(`${fn.name}: forbidden ${call.name}`);
    if (path === "src/cli/worker.ts") continue;
    const requires = requiresAdmission(path, fn.name);
    const delegated = fn.calls.find((c) => c.name === "prepareAdmittedStart");
    if (delegated !== undefined) errors.push(...spawnChainErrors(path, file, fn, delegated, all));
    if (requires) errors.push(...orderErrors(fn, delegated));
  }
  return errors;
}

test("HQ start and resume entry points admit before wakes and runner delegation", () => {
  const files = ts.sys.readDirectory(resolve(root, "src"), [".ts"]);
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  for (const pathName of files) {
    const path = relative(root, pathName).replaceAll("\\", "/");
    const file = program.getSourceFile(pathName);
    if (!file) throw new Error(path);
    expect(violations(path, readFileSync(pathName, "utf8"), { file, checker })).toEqual([]);
  }
});

test("compiler boundary rejects new callers and reordered effects, and permits worker execution", () => {
  expect(violations("src/tick/bypass.ts", "function bypass() { resumeSessionLocked(); }")).toEqual([
    "bypass: forbidden resumeSessionLocked",
  ]);
  for (const effect of ["wakeForRowDetailed", "resumeSessionLocked", "spawnSession"])
    expect(
      violations("src/tick/rules.ts", `function resumeStep() { ${effect}(); admit(); }`),
    ).toContain(`resumeStep: ${effect} before admission`);
  expect(
    violations(
      "src/cli/spawn.ts",
      "function spawnCommand() { wakeMachine(); spawnAdmission(); spawnSession(); }",
    ),
  ).toContain("spawnCommand: wakeMachine before admission");
  expect(
    violations(
      "src/cli/worker.ts",
      "function workerCommand() { spawnSession(); resumeSessionLocked(); }",
    ),
  ).toEqual([]);
});

test("aliased arrow-function bypass and a wake before delegation are rejected", () => {
  expect(
    violations(
      "src/tick/new.ts",
      'import {resumeSessionLocked as locked} from "../sessions/lifecycle.ts"; const bypass=()=>locked();',
    ),
  ).toContain("bypass: forbidden resumeSessionLocked");
  expect(
    violations(
      "src/sessions/lifecycle.ts",
      "function resumeStalled(){ wakeAuto(); autoResume(); }",
    ),
  ).toContain("resumeStalled: wakeAuto before admission");
});

test("delegated spawn admission rejects unchecked guards and early policy capture", () => {
  const command =
    "async function spawnCommand() { const admitted = await prepareAdmittedStart(); if (!admitted.ok) return; spawnSession(); }";
  const helper =
    "async function prepareAdmittedStart() { const card = await refuseCard(); if (card.refusal !== null) return; const admission = spawnAdmission(); if (admission !== null) return; engineerStart(a,b,c,d,e,lane); }";
  const check = (entry: string, body = helper) =>
    violations("src/cli/spawn.ts", `${entry}\n${body}`);
  expect(check(command)).toEqual([]);
  for (const entry of [
    command.replace("await prepare", "prepare"),
    command.replace("if (!admitted.ok) return;", ""),
    command.replace("const admitted", "wakeMachine(); const admitted"),
  ])
    expect(check(entry).length).toBeGreaterThan(0);
  for (const body of [
    helper.replace("await refuse", "refuse"),
    helper.replace("if (card.refusal !== null) return;", ""),
    helper.replace("if (admission !== null) return;", ""),
    helper.replace("const card", "engineerStart(a,b,c,d,e,lane); const card"),
  ])
    expect(check(command, body).length).toBeGreaterThan(0);
  expect(check(command, "").length).toBeGreaterThan(0);
});
