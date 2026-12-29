import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, trackerIdOf } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { accept } from "../../../src/flow/accept.ts";
import { buildConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("the mapping drops the repo prefix and keeps a bare id", () => {
  expect(trackerIdOf("acme-ai_FRX-2167")).toBe("FRX-2167");
  expect(trackerIdOf("lower-workspace_AGX-120")).toBe("AGX-120");
  expect(trackerIdOf("FRX-2167")).toBe("FRX-2167");
  expect(trackerIdOf("a-b-c_FRX-9")).toBe("FRX-9");
});

test("card-done for a prefixed card sends only the tracker id to the tracker", async () => {
  const clock = new FakeClock(1000);
  const db = Store.open(join(tempDir(), "devd.db"), clock);
  if (!db.ok) throw new Error(db.error.kind);
  const store = db.value;
  const tracker = new FakeTracker([
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  tracker.put("FRX-2167", "In Review");
  const known = ["FRX"];
  const refuse = (id: string) => !known.includes(id.slice(0, id.lastIndexOf("-")));
  const connection: import("../../../src/core/config.ts").Connection = {
    kind: "linear",
    workspace: "w",
    team: "FRX",
    api_key_env: "KEY",
    states: { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  };
  const built = buildConnection(
    {},
    { name: "c", connection },
    { KEY: "fixture" },
    fakeFactory({ c: tracker }).factory,
  );
  if (!built.ok) throw new Error(built.error.kind);
  const card = "acme-ai_FRX-2167";
  const commit = "a".repeat(40);
  store.recordLanding(CardId.parse(card), commit);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse(card),
      commit_sha: commit,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  const moved = await accept({ store, clock }, built.value, card, "tick", {
    actor: "tick",
    cause: "test",
    commit,
  });
  expect(moved.ok).toBe(true);
  const ids = tracker.calls.flatMap((c) => ("id" in c ? [c.id] : []));
  expect(ids.length).toBeGreaterThan(0);
  expect(ids.filter(refuse)).toEqual([]);
  expect(ids.every((id) => id === "FRX-2167")).toBe(true);
});

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

const CARD_OPS = new Set([
  "card",
  "cardProject",
  "blockedBy",
  "hasSubIssues",
  "openCard",
  "comment",
  "setState",
  "setMilestone",
  "updateCard",
  "setPriority",
  "addBlocks",
  "removeBlocks",
]);
const MAPPERS = new Set(["trackerId", "trackerIdOf", "trackerIdSafe"]);

const SCOPES = (n: ts.Node): boolean =>
  ts.isSourceFile(n) ||
  ts.isBlock(n) ||
  ts.isFunctionLike(n) ||
  ts.isCaseBlock(n) ||
  ts.isCatchClause(n) ||
  ts.isForStatement(n) ||
  ts.isForInStatement(n) ||
  ts.isForOfStatement(n);

type Decl = {
  readonly scope: ts.Node;
  readonly init: ts.Expression | null;
  readonly isConst: boolean;
};

/**
 * Card-op calls whose card argument is not shown to come from the mapping. An argument is
 * mapped when it is a call of a mapper, the `.data` of a mapped value, or a name that resolves
 * (nearest enclosing scope first) to a `const` with a mapped initializer that is never assigned
 * again. A parameter, a cast, a parse, a `let` or a property of an input is not mapped.
 */
function unmapped(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const walk = (node: ts.Node, visit: (n: ts.Node) => void) => {
    visit(node);
    ts.forEachChild(node, (c) => walk(c, visit));
  };
  const scopeOf = (n: ts.Node): ts.Node => {
    let p: ts.Node = n.parent;
    while (!SCOPES(p)) p = p.parent;
    return p;
  };
  const decls = new Map<string, Decl[]>();
  const assigned: { name: string; at: ts.Node }[] = [];
  const aliases = new Set<string>(); // names bound to a tracker
  const add = (name: ts.BindingName, decl: Decl) => {
    if (ts.isIdentifier(name)) decls.set(name.text, [...(decls.get(name.text) ?? []), decl]);
    else
      for (const el of name.elements)
        if (!ts.isOmittedExpression(el)) add(el.name, { ...decl, init: null });
  };
  const isTracker = (node: ts.Expression): boolean => {
    const t = node.getText().replace(/[?!]/g, "");
    return /(^|\.)tracker$/.test(t) || aliases.has(t);
  };
  walk(source, (n) => {
    if (ts.isParameter(n)) add(n.name, { scope: n.parent, init: null, isConst: false });
    if (ts.isVariableDeclaration(n)) {
      const list = n.parent;
      const isConst = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
      // A `var`/`let`/`const` in a for header or a block belongs to the nearest scope.
      add(n.name, { scope: scopeOf(n), init: n.initializer ?? null, isConst });
      if (ts.isIdentifier(n.name) && n.initializer !== undefined && isTracker(n.initializer))
        aliases.add(n.name.text);
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      assigned.push({ name: n.left.getText(), at: n });
  });
  const within = (inner: ts.Node, outer: ts.Node): boolean => {
    for (let p: ts.Node | undefined = inner; p !== undefined; p = p.parent)
      if (p === outer) return true;
    return false;
  };
  /** The initializer of the const that a name resolves to, or null when it is not a plain const. */
  const constInit = (e: ts.Identifier): ts.Expression | null => {
    const visible = (decls.get(e.text) ?? []).filter((d) => within(e, d.scope));
    const nearest = visible.sort((a, b) => b.scope.pos - a.scope.pos)[0];
    if (nearest === undefined || !nearest.isConst) return null;
    return assigned.some((a) => a.name === e.text && within(a.at, nearest.scope))
      ? null
      : nearest.init;
  };
  const mapped = (e: ts.Expression, depth = 0): boolean => {
    if (depth > 6) return false;
    if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e))
      return mapped(e.expression, depth + 1);
    if (ts.isCallExpression(e)) return MAPPERS.has(e.expression.getText());
    if (ts.isPropertyAccessExpression(e))
      return e.name.text === "data" && mapped(e.expression, depth + 1);
    const init = ts.isIdentifier(e) ? constInit(e) : null;
    return init !== null && mapped(init, depth + 1);
  };
  const bad: string[] = [];
  walk(source, (n) => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
    const { name, expression } = n.expression;
    if (!CARD_OPS.has(name.text) || !isTracker(expression)) return;
    const arg = n.arguments[0];
    if (arg !== undefined && !mapped(arg)) bad.push(`${file}: ${n.getText().split("\n")[0]}`);
  });
  return bad;
}

test("the scan finds a card id that did not go through the mapping", () => {
  const cases = [
    "await open.tracker.card(LinearId.parse(card));",
    "const id = LinearId.parse(card);\nawait open.tracker.setState(id, s);",
    "await open.tracker.comment(\n  LinearId.parse(\n    card,\n  ),\n  body,\n);",
    "const t = open.tracker;\nawait t.card(LinearId.parse(card));",
    "async function f(card: LinearId) {\n  await open.tracker.card(card);\n}",
    "await open.tracker.card(card as LinearId);",
    "const id = card;\nawait open.value.tracker.cardProject(id);",
    "const t = open.tracker;\nawait t.setState(\n  card,\n  s,\n);",
    "const id = trackerId(a);\ntry {\n  run();\n} catch (id) {\n  await open.tracker.card(id);\n}",
    "const id = trackerId(a);\nfor (const id of list) {\n  await open.tracker.card(id);\n}",
    "async function f(card: Input) {\n  await open.tracker.card(card.id);\n}",
    "let id = trackerId(a);\nid = card;\nawait open.tracker.card(id);",
    "const id = trackerId(a);\nfunction f(id: LinearId) {\n  return open.tracker.card(id);\n}",
  ];
  for (const c of cases) expect(unmapped("x.ts", c)).not.toEqual([]);
  const fine = [
    "await open.tracker.card(trackerId(card));",
    "const id = trackerId(card);\nawait open.tracker.setState(id, s);",
    "const id = trackerIdSafe(card);\nif (!id.success) return;\nawait open.tracker.card(id.data);",
    "const t = open.tracker;\nawait t.card(trackerId(card));",
    "function f(a) {\n  const id = trackerId(a);\n  return open.tracker.card(id);\n}\nfunction g(id: Input) {\n  return use(id);\n}",
  ];
  for (const c of fine) expect(unmapped("x.ts", c)).toEqual([]);
});

test("every tracker card call takes its card id from the mapping", () => {
  const bad = sources("src").flatMap((f) => {
    const text = readFileSync(f, "utf8");
    // Only a file that names a card op on a tracker can hold such a call.
    return /tracker\??\.\w+\(|\btracker\b/.test(text) ? unmapped(f, text) : [];
  });
  expect(bad).toEqual([]);
});
