/**
 * A machine is stopped by one function, `stopIdleMachine` in src/machines/stop.ts. This test
 * reads the sources and fails when any other file that can hold a machine provider reaches its
 * `stop`, by a call, an alias, a destructured method, a computed key or a constant key. It also
 * fails when a file that is not on a reviewed list mentions the cloud's command line, so a new
 * shell wrapper cannot run a stop unseen.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "@swc/core";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { SourceScan } from "../../helpers/source-scan.ts";

type Ast = { readonly [key: string]: unknown };
const ast = (v: unknown): Ast | null =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : null;
const nodes = (v: unknown): Ast[] =>
  Array.isArray(v) ? v.flatMap(nodes) : ast(v) ? [ast(v) ?? {}] : [];
function* walk(v: unknown): Generator<Ast> {
  for (const n of nodes(v)) {
    if (typeof n.type === "string") yield n;
    for (const [k, c] of Object.entries(n)) if (k !== "span") yield* walk(c);
  }
}

/** The names of the constants a file binds to the string "stop". */
function stopConstants(program: unknown): Set<string> {
  const names = new Set<string>();
  for (const n of walk(program)) {
    const id = ast(n.id);
    const init = ast(n.init);
    if (n.type === "VariableDeclarator" && id?.type === "Identifier" && init !== null) {
      const text = init.type === "StringLiteral" ? `${init.value}` : null;
      if (text === "stop") names.add(`${id.value}`);
    }
  }
  return names;
}

/** The member name a key gives: a name, a string literal, or a constant bound to "stop". */
function keyName(key: Ast | null, constants: ReadonlySet<string>): string | null {
  if (key === null) return null;
  if (key.type === "Identifier" || key.type === "StringLiteral") return `${key.value}`;
  if (key.type !== "Computed") return null;
  const inner = ast(key.expression);
  if (inner?.type === "StringLiteral") return `${inner.value}`;
  if (inner?.type === "Identifier" && constants.has(`${inner.value}`)) return "stop";
  if (inner?.type === "TemplateLiteral" && nodes(inner.expressions).length === 0) {
    return nodes(inner.quasis)
      .map((q) => `${q.cooked ?? ""}`)
      .join("");
  }
  return null;
}

function isSessionReceiver(value: unknown, names: readonly string[]): boolean {
  const receiver = ast(value);
  const name = receiver?.type === "CallExpression" ? ast(receiver.callee) : receiver;
  return name?.type === "Identifier" && names.includes(String(name.value));
}

/** The references to a member called `stop` in one source file: one entry for each. */
function stopReferences(source: string, sessionReceivers: readonly string[] = []): string[] {
  const program = parseSync(source, { syntax: "typescript", target: "esnext" });
  const constants = stopConstants(program);
  const found: string[] = [];
  for (const n of walk(program)) {
    const property = n.type === "MemberExpression" ? ast(n.property) : null;
    if (property !== null && isSessionReceiver(n.object, sessionReceivers)) continue;
    const pattern = n.type === "KeyValuePatternProperty" ? ast(n.key) : null;
    const shorthand = n.type === "AssignmentPatternProperty" ? ast(n.key) : null;
    for (const key of [property, pattern, shorthand]) {
      if (keyName(key, constants) === "stop") found.push(`${n.type}`);
    }
  }
  return found;
}

/** The modules a file imports, as written. */
function importsOf(source: string): string[] {
  const program = parseSync(source, { syntax: "typescript", target: "esnext" });
  return nodes(ast(program)?.body)
    .filter((n) => n.type === "ImportDeclaration")
    .map((n) => `${ast(n.source)?.value}`);
}

/** Whether a file is in src/machines or imports a module of it, so it can hold a provider. */
const reachesProviders = (rel: string, source: string): boolean =>
  rel.startsWith("src/machines/") ||
  /provider/i.test(source) ||
  importsOf(source).some((m) => /(^|\/)machines\//.test(m));

describe("stopReferences finds every way to reach a member called stop", () => {
  const cases: [string, string][] = [
    ["a call", "provider.stop();"],
    ["an alias", "const p = provider; p.stop();"],
    ["a method taken out", "const f = provider.stop; f();"],
    ["a bound method", "provider.stop.call(provider);"],
    ["a computed key", 'provider["stop"]();'],
    ["a constant key", 'const K = "stop"; provider[K]();'],
    ["a template key", "provider[`stop`]();"],
    ["a destructured method", "const { stop } = provider; stop();"],
    ["a renamed destructured method", "const { stop: halt } = provider; halt();"],
    ["a destructured constant key", 'const K = "stop"; const { [K]: halt } = provider;'],
    ["a parameter pattern", "function f({ stop }: { stop(): void }) { stop(); }"],
    ["a chain", "deps.providers(cfg).stop();"],
  ];
  for (const [what, source] of cases) {
    test(`finds ${what}`, () => {
      expect(stopReferences(source)).not.toEqual([]);
    });
  }

  test("a session stop exception still catches cloud stop calls and aliases", () => {
    const source =
      'runner.stop(ref); const cloud = deps.provider; const { stop } = cloud; cloud["stop"]();';
    expect(stopReferences(source, ["runner"])).toEqual([
      "AssignmentPatternProperty",
      "MemberExpression",
    ]);
  });

  test("finds nothing in code that has no member called stop", () => {
    const source =
      'provider.start(); const stop = 1; f(stop); machines[alias]; const K = "go"; x[K];';
    expect(stopReferences(source)).toEqual([]);
  });
});

describe("reachesProviders finds every file that can hold a provider", () => {
  test("a file in src/machines", () => {
    expect(reachesProviders("src/machines/new.ts", "export const a = 1;")).toBe(true);
  });
  test("a file that imports a module of src/machines under another name", () => {
    const source = 'import { makeGce as g } from "../machines/gce.ts"; g().stop();';
    expect(reachesProviders("src/cli/x.ts", source)).toBe(true);
  });
  test("a file that mentions a provider", () => {
    expect(reachesProviders("src/cli/x.ts", "const p = deps.provider;")).toBe(true);
  });
  test("a file that does neither", () => {
    expect(reachesProviders("src/cli/x.ts", "runner.stop(ref);")).toBe(false);
  });
});

/** Where the stop is called, and the provider that runs it. */
const CALLER = "src/machines/stop.ts";
const IMPLEMENTATION = "src/machines/gce.ts";

// These files use a model billing provider and also stop sessions through SessionRunner.
// Keep scanning every other receiver and every destructured stop in these files.
const SESSION_STOP_RECEIVERS = new Map([
  ["src/cli/worker.ts", ["runner"]],
  ["src/sessions/lifecycle.ts", ["runner", "runnerOf"]],
  ["src/sessions/spawn.ts", ["runner"]],
]);

/**
 * The files that may name the cloud's command line, each read when it was added: the provider,
 * its describe call, the doctor's reads, a hook that blocks a cloud delete, and the guards. None
 * of them stops a machine. A new file that names it must be read, and added here.
 */
const CLOUD_CLI_FILES = [
  "src/cli/doctor-providers.ts",
  "src/cli/hook-gcloud.ts",
  "src/cli/hook.ts",
  "src/machines/gce-describe.ts",
  "src/machines/reach.ts",
  IMPLEMENTATION,
  "src/sessions/gcloud-delete.ts",
  "src/sessions/guard.ts",
];

/** Files under the directories that hold scripts, hooks and prompts. */
function otherFiles(): { rel: string; text: string }[] {
  const files: { rel: string; text: string }[] = [];
  const stack = ["scripts", "plugin", "roles", "lint"]
    .map((dir) => join(REPO_ROOT, dir))
    .filter((dir) => existsSync(dir));
  for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) stack.push(path);
      else files.push({ rel: path.slice(REPO_ROOT.length + 1), text: readFileSync(path, "utf8") });
    }
  }
  return files;
}

/**
 * The files that name the cloud's command line, which a wrapper needs to run a stop. This reads
 * literal text: a command that a script builds from pieces at run time is not covered.
 */
const namesCloudCli = (files: { rel: string; text: string }[]): string[] =>
  files.filter((f) => /\bgcloud\b/.test(f.text)).map((f) => f.rel);

describe("the stop path", () => {
  const sources = SourceScan.read(REPO_ROOT, "src");

  test("only stop.ts reaches a provider's stop", () => {
    const reached = sources
      .filter((f) => f.rel !== CALLER && f.rel !== IMPLEMENTATION)
      .filter((f) => reachesProviders(f.rel, f.text))
      .filter((f) => stopReferences(f.text, SESSION_STOP_RECEIVERS.get(f.rel)).length > 0)
      .map((f) => f.rel);
    expect(reached).toEqual([]);
  });

  test("stop.ts calls it exactly once", () => {
    const own = sources.find((f) => f.rel === CALLER);
    expect(own).toBeDefined();
    expect(stopReferences(own?.text ?? "")).toEqual(["MemberExpression"]);
  });

  test("no file outside the reviewed list names the cloud's command line", () => {
    const named = namesCloudCli([...sources, ...otherFiles()])
      .filter((rel) => !CLOUD_CLI_FILES.includes(rel))
      .sort();
    expect(named).toEqual([]);
  });

  test("a shell wrapper that names the cloud's command line is found", () => {
    const wrapper = [
      { rel: "scripts/halt.sh", text: 'CLI=gcloud\n"$CLI" compute instances stop vm' },
    ];
    expect(namesCloudCli(wrapper)).toEqual(["scripts/halt.sh"]);
  });

  test("no file outside the provider runs the cloud's stop verb", () => {
    const verb = /instances["',\s\]]+stop\b/;
    const runs = [...sources, ...otherFiles()]
      .filter((f) => f.rel !== IMPLEMENTATION && verb.test(f.text))
      .map((f) => f.rel);
    expect(runs).toEqual([]);
  });
});
