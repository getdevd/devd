/**
 * The test-hygiene check of the lint gate (scripts/lint.sh). It parses every .ts file
 * under <root>/test and refuses the forms that made the suite flaky or weak:
 *
 *   temp-dir        mkdtemp, os.tmpdir() or a literal /tmp (in a string or at the start
 *                   of a template) outside test/helpers/tmp.ts: every temp path comes
 *                   from the helper, under the run's TMPDIR.
 *   timing          setTimeout, setInterval, Bun.sleep, Bun.sleepSync, performance.now(),
 *                   Date.now(), new Date(), process.hrtime() or Bun.nanoseconds(): a test
 *                   waits on a handshake and reads time from a Clock, so its result
 *                   does not depend on how loaded the machine is.
 *   direct-spawn    Bun.spawn, Bun.spawnSync or Bun.$: a child starts through exec() or
 *                   run(), with a timeout and a controlled env.
 *   no-timeout      a real child started through exec() or run() whose request does not
 *                   name its timeoutMs where the call is written.
 *   swallowed-catch in test/helpers/, .catch(() => value), or a catch block that returns
 *                   a value without rethrowing: a failed observation turned into a value
 *                   can pass for the expected result.
 *   heavy-concurrent test.concurrent in a file that starts a heavy helper (a full lint,
 *                   a build or a binary compile).
 *   child-env       an `env: { ... }` literal in a request to exec() or run(): a child's
 *                   environment is built by childEnv() in test/helpers/env.ts, which
 *                   fixes PATH, git config and locale and forwards TMPDIR and
 *                   DEVD_TEST_RUN, so the gate's run root and marker reach every child.
 *   machine-env     process.env.PATH or HOME read, or process.env spread into a child's
 *                   env, outside test/helpers/env.ts (the controlled child environment).
 *   real-clock      the name systemClock (an import, a use, an alias, a destructuring or a
 *                   member of the clock module's namespace, followed like the timing rule does)
 *                   in a test file, except the paths in lint/real-clock-lists.ts: a test
 *                   uses a FakeClock or a helper from test/helpers. Sleeps on a FakeClock
 *                   are virtual and stay allowed.
 *   real-deadline  in a gate-tier test (a .test.ts file under test/unit or test/integration):
 *                   `timeoutMs: <literal>` of 500 or more, or `sleep <n>` of 0.5 s or more in
 *                   a string or template (a shell command). A real second-scale wait is flaky
 *                   on a loaded host: use a FakeClock and a readiness handshake, or say in a
 *                   `hygiene-allow real-deadline` comment why the wait does not decide the
 *                   result (a kill limit for a child that should end at once, a hang that
 *                   the test kills).
 *
 * A name is followed to what it stands for before a rule looks at it: a named, default
 * or namespace import (`import { sleep } from "bun"`, `import * as cli from ...`), a
 * local alias (`const now = Date.now`), a destructuring (`const { sleep } = Bun`) and
 * `globalThis.` all resolve to the same canonical name.
 *
 * A line can be let through with a comment on the line above or the same line:
 * `// hygiene-allow <rule>: <reason>`. The reason is required.
 *
 * usage: bun lint/test-hygiene.ts [root]   (root defaults to the current directory)
 * Prints one line per finding, `file:line rule: message`, and exits 1 if there is any.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync } from "@swc/core";
import { REAL_CLOCK_ALLOWED } from "./real-clock-lists.ts";

type Node = { readonly [key: string]: unknown };
type Finding = { readonly line: number; readonly rule: string; readonly message: string };

function isNode(v: unknown): v is Node {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function kind(v: unknown): string {
  return isNode(v) && typeof v.type === "string" ? v.type : "";
}

function child(node: Node | null, key: string): Node | null {
  const v = node?.[key];
  return isNode(v) ? v : null;
}

function children(node: Node | null, key: string): Node[] {
  const v = node?.[key];
  return Array.isArray(v) ? v.filter(isNode) : [];
}

function text(node: Node | null, key: string): string | null {
  const v = node?.[key];
  return typeof v === "string" ? v : null;
}

function start(node: Node): number {
  const s = child(node, "span")?.start;
  return typeof s === "number" ? s : 0;
}

/** Every node under `root`, depth first, with its parent. */
function* walk(root: unknown, parent: Node | null = null): Generator<[Node, Node | null]> {
  if (Array.isArray(root)) {
    for (const item of root) yield* walk(item, parent);
    return;
  }
  if (!isNode(root)) return;
  const isTyped = typeof root.type === "string";
  if (isTyped) yield [root, parent];
  for (const [key, value] of Object.entries(root)) {
    if (key !== "span" && typeof value === "object") yield* walk(value, isTyped ? root : parent);
  }
}

/** A member's property name, when it is written statically. */
function propName(prop: Node | null): string | null {
  if (kind(prop) === "Identifier") return text(prop, "value");
  if (kind(prop) === "Computed") {
    const inner = child(prop, "expression");
    if (kind(inner) === "StringLiteral") return text(inner, "value");
  }
  return null;
}

/** The value of property `name` in an object literal, if it writes one out. */
function property(obj: Node | null, name: string): Node | null {
  for (const p of children(obj, "properties")) {
    if (kind(p) === "KeyValueProperty" && text(child(p, "key"), "value") === name) {
      return child(p, "value");
    }
  }
  return null;
}

/** The property names an object literal writes out (spreads are not counted). */
function keys(obj: Node): string[] {
  const out: string[] = [];
  for (const p of children(obj, "properties")) {
    if (kind(p) === "Identifier") out.push(text(p, "value") ?? "");
    else if (kind(p) === "KeyValueProperty") {
      const key = child(p, "key");
      out.push(text(key, "value") ?? "");
    }
  }
  return out;
}

function hasThrow(node: Node | null): boolean {
  for (const [n] of walk(node)) if (kind(n) === "ThrowStatement") return true;
  return false;
}

/** True when a block hands back a value: a `return <value>` anywhere in it. */
function returnsValue(node: Node | null): boolean {
  for (const [n] of walk(node)) {
    if (kind(n) === "ReturnStatement" && child(n, "argument") !== null) return true;
  }
  return false;
}

/**
 * Modules whose exports matter, by import specifier, with the prefix their exports
 * resolve to: Bun's and the timers' own globals, the test helpers that start children.
 */
function moduleOf(spec: string): string | null {
  if (spec === "bun") return "Bun.";
  if (/^(node:)?timers(\/promises)?$/.test(spec)) return "";
  if (/^(node:)?perf_hooks$/.test(spec)) return "";
  if (/^(node:)?fs(\/promises)?$/.test(spec)) return "fs:";
  if (/^(node:)?os$/.test(spec)) return "os:";
  if (/(^|\/)helpers\/cli\.ts$|^\.\/cli\.ts$/.test(spec)) return "cli:";
  if (/\/core\/run\.ts$/.test(spec)) return "run:";
  if (/\/core\/clock\.ts$/.test(spec)) return "clock:";
  return null;
}

/** Local names and what they stand for: canonical names such as `Bun.sleep`. */
type Symbols = Map<string, string>;

/** The canonical name an expression stands for, or "" when it is not a plain name. */
function resolve(expr: Node | null, symbols: Symbols): string {
  if (kind(expr) === "Identifier") {
    const name = text(expr, "value") ?? "";
    return symbols.get(name) ?? name;
  }
  if (kind(expr) === "ParenthesisExpression" || kind(expr) === "TsAsExpression") {
    return resolve(child(expr, "expression"), symbols);
  }
  if (kind(expr) === "MemberExpression") {
    const base = resolve(child(expr, "object"), symbols);
    const prop = propName(child(expr, "property")) ?? "[]";
    return member(base, prop);
  }
  return "";
}

/** `base.prop`, with globalThis dropped and a module namespace's export named. */
function member(base: string, prop: string): string {
  if (base === "globalThis" || base === "window" || base === "self") return prop;
  if (base.startsWith("ns:")) return `${base.slice(3)}${prop}`;
  return base === "" ? "" : `${base}.${prop}`;
}

/** Binds the local names an import of a module that matters introduces. */
function bindImport(node: Node, symbols: Symbols): void {
  const prefix = moduleOf(text(child(node, "source"), "value") ?? "");
  if (prefix === null) return;
  for (const spec of children(node, "specifiers")) {
    const local = text(child(spec, "local"), "value");
    if (local === null) continue;
    if (kind(spec) === "ImportSpecifier") {
      symbols.set(local, `${prefix}${text(child(spec, "imported"), "value") ?? local}`);
    } else {
      // A default or namespace import: its members are the module's exports.
      symbols.set(local, prefix === "Bun." ? "Bun" : `ns:${prefix}`);
    }
  }
}

/** Binds the names `{ sleep }` or `{ now: n }` takes from `target`. */
function bindPattern(pattern: Node, target: string, symbols: Symbols): void {
  for (const p of children(pattern, "properties")) {
    const keyNode = child(p, "key");
    const key = text(keyNode, "value");
    const value = kind(p) === "KeyValuePatternProperty" ? child(p, "value") : keyNode;
    const local = text(value, "value");
    if (key !== null && local !== null) symbols.set(local, member(target, key));
  }
}

/** Binds the names an import, an alias or a destructuring introduces. */
function bind(node: Node, symbols: Symbols): void {
  if (kind(node) === "ImportDeclaration") {
    bindImport(node, symbols);
    return;
  }
  if (kind(node) !== "VariableDeclarator") return;
  const id = child(node, "id");
  const target = resolve(child(node, "init"), symbols);
  if (target === "") return;
  if (kind(id) === "Identifier") symbols.set(text(id, "value") ?? "", target);
  else if (kind(id) === "ObjectPattern" && id !== null) bindPattern(id, target, symbols);
}

const TIMING = new Set([
  "setTimeout",
  "setInterval",
  "Bun.sleep",
  "Bun.sleepSync",
  "performance.now",
  "Date.now",
  "process.hrtime",
  "process.hrtime.bigint",
  "Bun.nanoseconds",
]);
const SPAWN = new Set(["Bun.spawn", "Bun.spawnSync", "Bun.$"]);
const STARTERS = new Set(["cli:exec", "run:run"]);
const TEMP_CALLS = /(^|[.:])(mkdtemp|mkdtempSync|tmpdir)$/;
const LITERAL_TMP = /(^|[\s"'=:])\/tmp(\/|$|[\s"'])/;
const CONCURRENT = /^(test|it|describe)\.concurrent(\.|$)/;
const HEAVY_CALLS = /(^|[.:])(buildHostBinary|lint)$/;
const GATE_TEST = /^test\/(unit|integration)\/.*\.test\.ts$/;
/** The shortest real wait the real-deadline rule names, in milliseconds. */
const REAL_DEADLINE_MS = 500;
const SLEEP_WORD = /(^|[^\w./-])sleep\s+(\d+(?:\.\d+)?)(?![\w.])/g;
const MACHINE_ENV = new Set(["process.env.PATH", "process.env.HOME"]);

type Context = {
  readonly rel: string;
  readonly findings: Finding[];
  readonly line: (node: Node) => number;
  readonly symbols: Symbols;
};

function report(ctx: Context, node: Node, rule: string, message: string): void {
  ctx.findings.push({ line: ctx.line(node), rule, message });
}

/** True when a .catch() handler returns instead of rethrowing. */
function swallows(handler: Node | null): boolean {
  if (!["ArrowFunctionExpression", "FunctionExpression"].includes(kind(handler))) return false;
  const body = child(handler, "body");
  const block = kind(body) === "BlockStatement" || kind(body) === "FunctionBody";
  return !block || !hasThrow(body);
}

function checkCall(ctx: Context, call: Node): void {
  const name = resolve(child(call, "callee"), ctx.symbols);
  const first = child(children(call, "arguments")[0] ?? null, "expression");
  if (TIMING.has(name)) {
    report(ctx, call, "timing", `${name}(): wait on a handshake and read time from a Clock`);
  }
  if (SPAWN.has(name)) {
    report(ctx, call, "direct-spawn", `${name}(): start a child with exec() or run()`);
  }
  if (TEMP_CALLS.test(name) && ctx.rel !== "test/helpers/tmp.ts") {
    report(ctx, call, "temp-dir", `${name}(): make temp paths with test/helpers/tmp.ts`);
  }
  const startsChild = STARTERS.has(name);
  const shown = name.replace(/^\w+:/, "");
  if (
    startsChild &&
    (kind(first) !== "ObjectExpression" || !keys(first ?? {}).includes("timeoutMs"))
  ) {
    report(ctx, call, "no-timeout", `${shown}() of a real child must write its timeoutMs here`);
  }
  const env = startsChild ? property(first, "env") : null;
  if (env !== null && kind(env) === "ObjectExpression") {
    report(ctx, env, "child-env", `${shown}() env literal: build it with childEnv()`);
  }
  if (ctx.rel.startsWith("test/helpers/") && name.endsWith(".catch") && swallows(first)) {
    report(ctx, call, "swallowed-catch", ".catch() turns a failure into a value; rethrow it");
  }
}

type FileState = { heavy: boolean; readonly concurrent: Node[]; readonly body: unknown };

function checkTmp(ctx: Context, node: Node, value: string): void {
  if (LITERAL_TMP.test(value) && ctx.rel !== "test/helpers/tmp.ts") {
    report(ctx, node, "temp-dir", "a literal /tmp: make temp paths with test/helpers/tmp.ts");
  }
}

/** `sleep <n>` of REAL_DEADLINE_MS or more in a shell command written as a string. */
function checkSleep(ctx: Context, node: Node, value: string): void {
  if (!GATE_TEST.test(ctx.rel)) return;
  for (const m of value.matchAll(SLEEP_WORD)) {
    if (Number(m[2]) * 1000 >= REAL_DEADLINE_MS) {
      report(ctx, node, "real-deadline", `sleep ${m[2]}: a real wait; use a clock or a handshake`);
    }
  }
}

/** `timeoutMs: <literal>` of REAL_DEADLINE_MS or more. */
function checkTimeoutMs(ctx: Context, node: Node): void {
  if (!GATE_TEST.test(ctx.rel) || text(child(node, "key"), "value") !== "timeoutMs") return;
  const value = child(node, "value");
  const ms = kind(value) === "NumericLiteral" ? value?.value : undefined;
  if (typeof ms === "number" && ms >= REAL_DEADLINE_MS) {
    // A property has no span of its own: its value's span places it.
    report(ctx, value ?? node, "real-deadline", `timeoutMs: ${ms}: a real deadline; use a clock`);
  }
}

function checkString(ctx: Context, node: Node, state: FileState): void {
  const value = text(node, "value") ?? "";
  if (value === "--compile") state.heavy = true;
  checkTmp(ctx, node, value);
  checkSleep(ctx, node, value);
}

/** A template whose fixed text starts with /tmp is a literal temp path too. */
function checkTemplate(ctx: Context, node: Node): void {
  const head = children(node, "quasis")[0];
  const value = text(head ?? null, "cooked") ?? text(head ?? null, "raw") ?? "";
  if (/^\/tmp(\/|$)/.test(value)) checkTmp(ctx, node, value);
  for (const quasi of children(node, "quasis")) {
    checkSleep(ctx, node, text(quasi, "cooked") ?? text(quasi, "raw") ?? "");
  }
}

function checkEnvRead(ctx: Context, node: Node, parent: Node | null, state: FileState): void {
  if (ctx.rel === "test/helpers/env.ts") return;
  if (kind(node) === "MemberExpression") {
    const name = resolve(node, ctx.symbols);
    if (MACHINE_ENV.has(name)) {
      report(ctx, node, "machine-env", `${name}: build a child env with test/helpers/env.ts`);
    }
    return;
  }
  const spread = resolve(child(node, "arguments"), ctx.symbols);
  if (spread === "process.env" && kind(parent) === "ObjectExpression" && parent !== null) {
    if (envValued(state.body, parent)) {
      // A spread element has no span of its own: its argument's span places it.
      report(
        ctx,
        child(node, "arguments") ?? node,
        "machine-env",
        "process.env spread into a child env",
      );
    }
  }
}

/** `new Date()` with no argument reads the wall clock. */
function checkNew(ctx: Context, node: Node): void {
  const name = resolve(child(node, "callee"), ctx.symbols);
  if (name === "Date" && children(node, "arguments").length === 0) {
    report(ctx, node, "timing", "new Date(): read time from a Clock");
  }
}

const REAL_CLOCK = "clock:systemClock";

function reportClock(ctx: Context, node: Node): void {
  if (REAL_CLOCK_ALLOWED.includes(ctx.rel)) return;
  report(ctx, node, "real-clock", "use a FakeClock, or a helper from test/helpers");
}

/**
 * Any mention of `systemClock` by its name: the import, a use, an alias or a
 * destructuring all write it.
 */
function checkClock(ctx: Context, node: Node): void {
  if (text(node, "value") === "systemClock") reportClock(ctx, node);
}

/** A member that stands for the clock module's systemClock: `clocks["systemClock"]`. */
function checkClockMember(ctx: Context, node: Node): void {
  if (resolve(node, ctx.symbols) === REAL_CLOCK) reportClock(ctx, node);
}

/** In test/helpers/, a catch block that hands back a value without rethrowing. */
function checkCatch(ctx: Context, node: Node): void {
  if (!ctx.rel.startsWith("test/helpers/")) return;
  const body = child(node, "body");
  if (returnsValue(body) && !hasThrow(body)) {
    report(ctx, node, "swallowed-catch", "a catch that returns a value hides the failure");
  }
}

function visit(ctx: Context, node: Node, parent: Node | null, state: FileState) {
  switch (kind(node)) {
    case "ImportDeclaration":
    case "VariableDeclarator":
      bind(node, ctx.symbols);
      if (/fixture-repo\.ts$/.test(text(child(node, "source"), "value") ?? "")) state.heavy = true;
      return;
    case "CallExpression": {
      checkCall(ctx, node);
      const name = resolve(child(node, "callee"), ctx.symbols);
      if (CONCURRENT.test(name)) state.concurrent.push(node);
      if (HEAVY_CALLS.test(name)) state.heavy = true;
      return;
    }
    case "TaggedTemplateExpression":
      if (SPAWN.has(resolve(child(node, "tag"), ctx.symbols))) {
        report(ctx, node, "direct-spawn", "Bun.$: start a child with exec() or run()");
      }
      return;
    case "NewExpression":
      checkNew(ctx, node);
      return;
    case "CatchClause":
      checkCatch(ctx, node);
      return;
    case "Identifier":
      checkClock(ctx, node);
      return;
    case "StringLiteral":
      checkString(ctx, node, state);
      return;
    case "TemplateLiteral":
      checkTemplate(ctx, node);
      return;
    case "KeyValueProperty":
      checkTimeoutMs(ctx, node);
      return;
    case "MemberExpression":
    case "SpreadElement":
      if (kind(node) === "MemberExpression") checkClockMember(ctx, node);
      checkEnvRead(ctx, node, parent, state);
      return;
    default:
      return;
  }
}

function checkFile(rel: string, source: string): Finding[] {
  // The leading ";" pins the first byte, so a span maps back to a byte offset.
  const prefixed = `;${source}`;
  const module = parseSync(prefixed, { syntax: "typescript", comments: false });
  const base = start(module);
  const bytes = Buffer.from(prefixed);
  const ctx: Context = {
    rel,
    findings: [],
    line: (node) =>
      bytes
        .subarray(0, start(node) - base)
        .toString()
        .split("\n").length,
    symbols: new Map(),
  };
  // Imports first, wherever they are written, then the file in order.
  for (const [node] of walk(module.body)) {
    if (kind(node) === "ImportDeclaration") bind(node, ctx.symbols);
  }
  const state: FileState = { heavy: false, concurrent: [], body: module.body };
  for (const [node, parent] of walk(module.body)) visit(ctx, node, parent, state);
  if (state.heavy) {
    for (const node of state.concurrent) {
      report(ctx, node, "heavy-concurrent", "test.concurrent in a file that starts a heavy helper");
    }
  }
  const seen = new Set<string>();
  const unique = ctx.findings.filter((f) => {
    const id = `${f.line}:${f.rule}:${f.message}`;
    return !seen.has(id) && seen.add(id);
  });
  return allowed(source, unique);
}

/** True when `obj` is the value of a property named `env`. */
function envValued(body: unknown, obj: Node): boolean {
  for (const [n] of walk(body)) {
    if (kind(n) === "KeyValueProperty" && child(n, "value") === obj) {
      return text(child(n, "key"), "value") === "env";
    }
  }
  return false;
}

const ALLOW = /\/\/\s*hygiene-allow\s+([\w-]+):\s*\S/;

/** Drops findings let through by a `hygiene-allow` comment on the same line or the one above. */
function allowed(source: string, findings: readonly Finding[]): Finding[] {
  const lines = source.split("\n");
  const allows = (n: number, rule: string) => ALLOW.exec(lines[n - 1] ?? "")?.[1] === rule;
  return findings.filter((f) => !allows(f.line, f.rule) && !allows(f.line - 1, f.rule));
}

function testFiles(root: string): string[] {
  return readdirSync(join(root, "test"), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => relative(root, join(e.parentPath, e.name)))
    .sort();
}

const root = process.argv[2] ?? process.cwd();
let count = 0;
for (const rel of testFiles(root)) {
  for (const f of checkFile(rel, readFileSync(join(root, rel), "utf8"))) {
    console.log(`${rel}:${f.line} ${f.rule}: ${f.message}`);
    count += 1;
  }
}
if (count > 0) {
  console.log(`test-hygiene: ${count} finding(s)`);
  process.exit(1);
}
console.log("test-hygiene: clean");
