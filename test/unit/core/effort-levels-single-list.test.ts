/**
 * EFFORT_LEVELS is the only list of effort levels: the validator and the launcher use it,
 * and no other code in src/ writes the names out as a list. The scan parses with SWC (the
 * TypeScript 7 package has no in-process parser) and reads src/ only, never test fixtures.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync } from "@swc/core";
import { REPO_ROOT } from "../../helpers/paths.ts";

type Ast = { readonly [key: string]: unknown };

const isAst = (v: unknown): v is Ast => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every node under `root`, with its parent chain's nodes skipped for `skip`. */
function* walk(root: unknown, skip?: Ast): Generator<Ast> {
  if (Array.isArray(root)) {
    for (const item of root) yield* walk(item, skip);
    return;
  }
  if (!isAst(root) || root === skip) return;
  if (typeof root.type === "string") yield root;
  for (const [key, value] of Object.entries(root)) if (key !== "span") yield* walk(value, skip);
}

const CONFIG = "src/core/config.ts";
const LAUNCHER = "src/sessions/claude/launch.ts";
const NAMES = new Set<string>(["low", "medium", "high", "xhigh", "max"]);
/**
 * Lists of effort names that are not effort levels. The finding severities of the spec
 * review are low, medium and high too; any other file with such a list fails the scan.
 */
const OTHER_DOMAINS: Readonly<Record<string, string>> = {
  "src/cli/review-spec.ts": "finding severities",
};
const isEffortWords = (words: (string | null)[]): boolean =>
  words.length >= 2 && words.every((w) => w !== null && NAMES.has(w));

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? tsFiles(join(dir, e.name))
      : e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")
        ? [join(dir, e.name)]
        : [],
  );
}

const parsed = tsFiles(join(REPO_ROOT, "src")).map((file) => ({
  rel: relative(REPO_ROOT, file),
  ast: parseSync(readFileSync(file, "utf8"), { syntax: "typescript" }),
}));

const isEffortList = (n: Ast): boolean => {
  if (n.type === "ArrayExpression") {
    const items = Array.isArray(n.elements) ? n.elements : [];
    const words = items.map((el) => {
      const e = isAst(el) && isAst(el.expression) ? el.expression : null;
      return e?.type === "StringLiteral" ? `${e.value}` : null;
    });
    return isEffortWords(words);
  }
  if (n.type === "TsUnionType") {
    const types = Array.isArray(n.types) ? n.types : [];
    const words = types.map((t) =>
      isAst(t) &&
      t.type === "TsLiteralType" &&
      isAst(t.literal) &&
      t.literal.type === "StringLiteral"
        ? `${t.literal.value}`
        : null,
    );
    return isEffortWords(words);
  }
  return false;
};

const declarations = (ast: unknown) =>
  [...walk(ast)].filter(
    (n) => n.type === "VariableDeclarator" && isAst(n.id) && n.id.value === "EFFORT_LEVELS",
  );

const references = (ast: unknown, skip?: Ast) =>
  [...walk(ast, skip)].filter((n) => n.type === "Identifier" && n.value === "EFFORT_LEVELS");

describe("EFFORT_LEVELS is the only list", () => {
  test("it holds the levels this scan looks for", async () => {
    const mod = await import("../../../src/core/config.ts");
    expect(mod.EFFORT_LEVELS).toBeDefined();
    expect([...(mod.EFFORT_LEVELS ?? [])].map(String).sort()).toEqual([...NAMES].sort());
  });

  test("it is defined once, in src/core/config.ts", () => {
    const where = parsed.flatMap((f) => declarations(f.ast).map(() => f.rel));
    expect(where).toEqual([CONFIG]);
  });

  test("no other literal list of effort names appears in src/", () => {
    const found = parsed.flatMap((f) => {
      const own = f.rel === CONFIG ? declarations(f.ast)[0] : undefined;
      return [...walk(f.ast, own)].filter(isEffortList).map(() => f.rel);
    });
    expect(found.filter((rel) => !Object.hasOwn(OTHER_DOMAINS, rel))).toEqual([]);
    // The exemption stays honest: the exempt file still holds the other list.
    expect(found.filter((rel) => Object.hasOwn(OTHER_DOMAINS, rel))).toHaveLength(
      Object.keys(OTHER_DOMAINS).length,
    );
  });

  test("the validator builds its enum from the constant", () => {
    const config = parsed.find((f) => f.rel === CONFIG);
    const calls = [...walk(config?.ast)].filter(
      (n) =>
        n.type === "CallExpression" &&
        isAst(n.callee) &&
        n.callee.type === "MemberExpression" &&
        isAst(n.callee.property) &&
        n.callee.property.value === "enum" &&
        Array.isArray(n.arguments) &&
        isAst(n.arguments[0]) &&
        isAst(n.arguments[0].expression) &&
        n.arguments[0].expression.type === "Identifier" &&
        n.arguments[0].expression.value === "EFFORT_LEVELS",
    );
    expect(calls).toHaveLength(1);
  });

  test("the launcher checks a level against the constant", () => {
    const launcher = parsed.find((f) => f.rel === LAUNCHER);
    const calls = [...walk(launcher?.ast)].filter(
      (n) =>
        n.type === "CallExpression" &&
        isAst(n.callee) &&
        n.callee.type === "MemberExpression" &&
        isAst(n.callee.object) &&
        n.callee.object.value === "EFFORT_LEVELS" &&
        isAst(n.callee.property) &&
        n.callee.property.value === "includes",
    );
    expect(calls.length).toBeGreaterThan(0);
  });

  test("the validator and the launcher accept the same set, and nothing else", async () => {
    const { EFFORT_LEVELS, Config } = await import("../../../src/core/config.ts");
    const { claudeLaunch } = await import("../../../src/sessions/claude/launch.ts");
    expect(EFFORT_LEVELS).toBeDefined();
    const candidates = [...(EFFORT_LEVELS ?? []), "ultra", "", "LOW", "Medium", "mid", "x-high"];
    const validator = (c: string) => Config.safeParse({ effort: { tl: c } }).success;
    const launcher = (c: string) => {
      // JSON.parse gives an untyped value, so a level outside the type can be passed.
      const opts = JSON.parse(JSON.stringify({ sessionId: "s", model: "m", effort: c }));
      const spec = {
        target: { role: "em" },
        cwd: "/w",
        rolePromptFile: "/r.md",
        firstMessage: "go",
        env: {},
        tools: { mcpServers: {}, allowedTools: [] },
      };
      try {
        claudeLaunch(JSON.parse(JSON.stringify(spec)), opts);
        return true;
      } catch {
        return false;
      }
    };
    const accepted = (check: (c: string) => boolean) => candidates.filter(check);
    expect(accepted(validator)).toEqual([...(EFFORT_LEVELS ?? [])]);
    expect(accepted(launcher)).toEqual(accepted(validator));
  });

  test("the launcher imports the constant from src/core/config.ts and uses it", () => {
    const launcher = parsed.find((f) => f.rel === LAUNCHER);
    expect(launcher).toBeDefined();
    const imports = [...walk(launcher?.ast)].filter(
      (n) =>
        n.type === "ImportDeclaration" &&
        isAst(n.source) &&
        `${n.source.value}`.endsWith("core/config.ts") &&
        Array.isArray(n.specifiers) &&
        n.specifiers.some(
          (s) =>
            isAst(s) &&
            isAst(s.local) &&
            s.local.value === "EFFORT_LEVELS" &&
            s.isTypeOnly !== true,
        ),
    );
    expect(imports).toHaveLength(1);
    // One reference is the import itself; the launcher must read the list at least once more.
    expect(references(launcher?.ast).length).toBeGreaterThan(1);
  });
});

/**
 * Whether the role validators of a config source are exactly `effortOf(<role>)` for each
 * of the roles, and `effortLevelOf`, which `effortOf` builds its level branches from,
 * returns `z.enum(EFFORT_LEVELS, ...)` with no chained call. A spread, a second value or
 * any other chained call is an extra acceptance branch and fails.
 */
function validatorsTraceToConstant(source: string): boolean {
  const ast = parseSync(source, { syntax: "typescript" });
  return (
    levelHelperIsBare(ast) &&
    effortOfUsesOnlyTheHelper(ast) &&
    roleCalls(ast) === "em,tl,engineer,planner"
  );
}

/** `effortOf` is built from `effortLevelOf` calls, `union`, `strictObject` and `optional` only. */
function effortOfUsesOnlyTheHelper(ast: unknown): boolean {
  const decl = [...walk(ast)].find(
    (n) => n.type === "VariableDeclarator" && isAst(n.id) && n.id.value === "effortOf",
  );
  if (decl === undefined) return false;
  const names = [...walk(decl.init)].flatMap((n) => {
    const callee = n.type === "CallExpression" && isAst(n.callee) ? n.callee : null;
    if (callee === null) return [];
    return [
      callee.type === "MemberExpression" && isAst(callee.property)
        ? `${callee.property.value}`
        : `${callee.value}`,
    ];
  });
  const allowed = new Set(["union", "strictObject", "optional", "effortLevelOf"]);
  return (
    names.every((n) => allowed.has(n)) &&
    names.filter((n) => n === "effortLevelOf").length === 5 &&
    unionMembersAreHelperCalls(decl.init) &&
    returnsTheUnionOnly(decl.init)
  );
}

/** The arrow returns `z.union([..], { error }).optional()` itself: no wrapper, no condition. */
function returnsTheUnionOnly(init: unknown): boolean {
  const body = isAst(init) && isAst(init.body) ? init.body : null;
  const union =
    body?.type === "CallExpression" &&
    isAst(body.callee) &&
    isAst(body.callee.property) &&
    body.callee.property.value === "optional" &&
    isAst(body.callee.object)
      ? body.callee.object
      : null;
  const callee = union !== null && isAst(union.callee) ? union.callee : null;
  const opts = union === null ? null : argAt(union, 1);
  return (
    union !== null &&
    callee?.type === "MemberExpression" &&
    isAst(callee.property) &&
    callee.property.value === "union" &&
    isAst(callee.object) &&
    callee.object.value === "z" &&
    Array.isArray(union.arguments) &&
    union.arguments.length === 2 &&
    isAst(opts) &&
    Array.isArray(opts.properties) &&
    opts.properties.length === 1
  );
}

const argAt = (call: Ast, i: number): Ast | null => {
  const arg = Array.isArray(call.arguments) ? call.arguments[i] : null;
  return isAst(arg) && isAst(arg.expression) ? arg.expression : null;
};

const isHelperCall = (n: unknown): boolean =>
  isAst(n) &&
  n.type === "CallExpression" &&
  isAst(n.callee) &&
  n.callee.type === "Identifier" &&
  n.callee.value === "effortLevelOf";

/** Every union member and object property is `effortLevelOf(..)`, with `.optional()` on a property. */
function unionMembersAreHelperCalls(init: unknown): boolean {
  const union = [...walk(init)].find(
    (n) =>
      n.type === "CallExpression" &&
      isAst(n.callee) &&
      isAst(n.callee.property) &&
      n.callee.property.value === "union",
  );
  const members = union === undefined ? null : argAt(union, 0);
  const list = isAst(members) && Array.isArray(members.elements) ? members.elements : [];
  const nodes = list.map((e) => (isAst(e) ? e.expression : null));
  const obj = nodes[1];
  const shape = isAst(obj) && obj.type === "CallExpression" ? argAt(obj, 0) : null;
  const props = isAst(shape) && Array.isArray(shape.properties) ? shape.properties : [];
  return (
    nodes.length === 2 &&
    isHelperCall(nodes[0]) &&
    props.length === 4 &&
    props.every((p) => {
      if (!isAst(p) || p.type !== "KeyValueProperty" || !isAst(p.value)) return false;
      const outer = p.value;
      return (
        outer.type === "CallExpression" &&
        isAst(outer.callee) &&
        isAst(outer.callee.property) &&
        outer.callee.property.value === "optional" &&
        isAst(outer.callee.object) &&
        isHelperCall(outer.callee.object)
      );
    })
  );
}

function levelHelperIsBare(ast: unknown): boolean {
  const decl = [...walk(ast)].find(
    (n) => n.type === "VariableDeclarator" && isAst(n.id) && n.id.value === "effortLevelOf",
  );
  const body = isAst(decl?.init) && isAst(decl.init.body) ? decl.init.body : null;
  if (body === null) return false;
  const chain = chainOf(body);
  return (
    chain !== null &&
    chain.base === "enum" &&
    chain.firstArg === "EFFORT_LEVELS" &&
    chain.methods.length === 0
  );
}

/** The first argument of a call: an identifier's name, else its node type in parentheses. */
function firstArgOf(call: Ast): string {
  const arg = Array.isArray(call.arguments) ? call.arguments[0] : null;
  const first = isAst(arg) && isAst(arg.expression) ? arg.expression : null;
  return first?.type === "Identifier" ? `${first.value}` : `(${first?.type})`;
}

/** A call chain `a.b(..).c(..)`: the method names after the base call, and the base. */
function chainOf(call: Ast): { base: string; firstArg: string; methods: string[] } | null {
  const methods: string[] = [];
  let at: Ast = call;
  for (;;) {
    if (at.type !== "CallExpression" || !isAst(at.callee) || at.callee.type !== "MemberExpression")
      return null;
    const name = isAst(at.callee.property) ? `${at.callee.property.value}` : "";
    const object = at.callee.object;
    if (isAst(object) && object.type === "CallExpression") {
      methods.unshift(name);
      at = object;
      continue;
    }
    return { base: name, firstArg: firstArgOf(at), methods };
  }
}

/** The roles `effortOf` is called with, in order. */
function roleCalls(ast: unknown): string {
  return [...walk(ast)]
    .filter((n) => n.type === "CallExpression" && isAst(n.callee) && n.callee.value === "effortOf")
    .flatMap((n) => {
      const arg = Array.isArray(n.arguments) ? n.arguments[0] : null;
      return isAst(arg) && isAst(arg.expression) ? [`${arg.expression.value}`] : [];
    })
    .join(",");
}

describe("the role validators trace to the constant", () => {
  const source = readFileSync(join(REPO_ROOT, CONFIG), "utf8");

  test("the real config source passes", () => {
    expect(validatorsTraceToConstant(source)).toBe(true);
  });

  test.each([
    [
      "an extra value in the list",
      (s: string) => s.replace(".enum(EFFORT_LEVELS", '.enum([...EFFORT_LEVELS, "ultra"]'),
    ],
    [
      "a second accepted type",
      (s: string) => s.replace(/(z\s*\.enum\(EFFORT_LEVELS[^;]*?\}\s*\))/, "$1.or(z.string())"),
    ],
    [
      "an extra branch in the role union",
      (s: string) =>
        s.replace(
          "effortLevelOf(`effort.$" + "{role}`),",
          "effortLevelOf(`effort.$" + "{role}`), z.string(),",
        ),
    ],
    [
      "a class key without the level validator",
      (s: string) =>
        s.replace(
          '"1-3": effortLevelOf(`effort.$' + "{role}.1-3`).optional()",
          '"1-3": z.string().optional()',
        ),
    ],
    [
      "a class key that is a schema reference",
      (s: string) =>
        s.replace('"4-10": effortLevelOf(`effort.$' + "{role}.4-10`).optional()", '"4-10": Other'),
    ],
    [
      "a spread in the class object",
      (s: string) => s.replace("default: effortLevelOf", "...Other, default: effortLevelOf"),
    ],
    ["a conditional around the union", (s: string) => s.replace(".union(", ".or(Other).union(")],
    [
      "a role without the validator",
      (s: string) => s.replace('engineer: effortOf("engineer")', "engineer: z.string().optional()"),
    ],
  ])("%s fails", (_name, mutate) => {
    const mutated = mutate(source);
    expect(mutated).not.toBe(source);
    expect(validatorsTraceToConstant(mutated)).toBe(false);
  });
});
