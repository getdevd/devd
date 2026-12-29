/** With the operator split on, devd types into the em pane only through the audit-loop wake. */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "@typescript/typescript6";
import { FakeClock } from "../../../src/core/clock.ts";
import { MessageKind } from "../../../src/core/message-kinds.ts";
import { KIND_CLASS } from "../../../src/core/message-routes.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import {
  type LifecycleDeps,
  pointsToPane,
  recoverSessionsLocked,
} from "../../../src/sessions/lifecycle.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;

function setup(operatorOn = true) {
  const home = homeWith({});
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd/devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.setOperatorOn(operatorOn);
  /** Every line typed into any pane: the fake pane's record. */
  const typed: { to: string; text: string }[] = [];
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: true });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    typeInto: async (row, text, onSubmitted) => {
      typed.push({ to: row.name, text });
      onSubmitted?.();
      return null;
    },
  };
  const rows: [string, string, NewSession["role"]][] = [
    ["s-em", "em", "em"],
    ["s-tl", "tl:devd", "tl"],
  ];
  for (const [id, name, role] of rows) {
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: null,
      project: role === "tl" ? "devd" : null,
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: NOW - 10 * HOUR,
    });
    store.setIdleSince(id, NOW - 1000);
  }
  return { store, deps, clock, typed };
}

const pass = async (t: ReturnType<typeof setup>) => {
  t.clock.advance(301_000);
  await recoverSessionsLocked(t.deps, {}, null, () => true, new Set(), true);
};

test("a devd message of any kind to em types nothing and is stored for devd inbox", async () => {
  const t = setup();
  const stored: number[] = [];
  for (const kind of MessageKind.options.filter((k) => k in KIND_CLASS)) {
    try {
      stored.push(
        t.store.addDevdMessage({
          kind,
          type: "message",
          from: "devd",
          to: "em",
          text: `k ${kind}`,
        }),
      );
    } catch {
      // A kind that the route table sends elsewhere never reaches em.
    }
  }
  // The send kinds of sessions: tell, ask, answer.
  const ask = t.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "s-tl",
    to: "em",
    text: "q",
  });
  stored.push(ask);
  stored.push(
    t.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "s-tl",
      to: "em",
      text: "n",
    }),
  );
  stored.push(
    t.store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "s-tl",
      to: "em",
      text: "a",
      reply_to: ask,
    }),
  );
  expect(stored.length).toBeGreaterThan(3);
  await pass(t);
  expect(t.typed.filter((x) => x.to === "em")).toEqual([]);
  const row = t.store.getSession("s-em");
  if (row === null) throw new Error("no em row");
  for (const id of stored) {
    const m = t.store.getMessage(id);
    if (m === null) throw new Error(`message ${id} is not stored`);
    expect(pointsToPane(row, m, true)).toBe(false);
  }
});

test("the same kind of message to a TL still types its pointer", async () => {
  const t = setup();
  t.store.addMessage({ kind: "session-ask", type: "ask", from: "s-em", to: "tl:devd", text: "q" });
  await pass(t);
  expect(t.typed.filter((x) => x.to === "tl:devd")).toHaveLength(1);
});

test("a line from the owner chat is typed into the em pane exactly once", async () => {
  const t = setup();
  t.store.addMessage({ kind: "owner-line", type: "message", from: "owner", to: "em", text: "hi" });
  await pass(t);
  expect(t.typed.filter((x) => x.to === "em")).toHaveLength(1);
});

test("the wake types exactly the line `audit loop` and takes no other line", async () => {
  expect(typeof lifecycle.wakeChiefOfStaff).toBe("function");
  expect(lifecycle.wakeChiefOfStaff.length).toBe(2);
  expect(lifecycle.AUDIT_LOOP_LINE).toBe("audit loop");
  const t = setup();
  const row = t.store.getSession("s-em");
  if (row === null) throw new Error("no em row");
  expect(await lifecycle.wakeChiefOfStaff(row, t.deps)).toBeNull();
  expect(t.typed.map((x) => x.text)).toEqual(["audit loop"]);
  const gone: typeof row = { ...row, status: "gone" };
  expect(await lifecycle.wakeChiefOfStaff(gone, t.deps)).not.toBeNull();
  expect(t.typed).toHaveLength(1);
});

test("without the operator split a message to em still types its pointer", async () => {
  const t = setup(false);
  t.store.addMessage({ kind: "session-tell", type: "message", from: "s-tl", to: "em", text: "n" });
  await pass(t);
  expect(t.typed.filter((x) => x.to === "em").length).toBeGreaterThan(0);
});

/** Every function of `src` that names a typing function, with the reason it may. */
const TYPING_FUNCTIONS: Readonly<Record<string, string>> = {
  "src/cli/message-delivery.ts:<top>": "import",
  "src/cli/message-delivery.ts:pushIdle": "target comes from pushTarget, gated by pointsToPane",
  "src/cli/messages.ts:<top>": "import",
  "src/cli/messages.ts:typeInto": "--pane: paneTarget never returns an em row",
  "src/cli/messages.ts:typePane": "--pane: paneTarget never returns an em row",
  "src/cli/pane-typing.ts:typeIntoRow": "the typing itself",
  "src/cli/sessions.ts:<top>": "import",
  "src/cli/sessions.ts:openSessionDeps": "binds typeInto for the lifecycle",
  "src/sessions/lifecycle.ts:<top>": "the type of the dependency",
  "src/sessions/lifecycle.ts:typeBackstop": "pending mail comes from pointerWork, gated",
  "src/sessions/lifecycle.ts:wakeChiefOfStaff": "the one wake function",
  "src/tick/calls.ts:life": "the tick's bounded wrapper",
  "src/tick/tl-wake.ts:<top>": "the type of the dependency",
  "src/tick/tl-wake.ts:wakeParent": "mail comes from dueMail, gated",
  "src/tick/tl-wake.ts:wakeParentsWithMail": "mail comes from dueMail, gated",
};

/** The functions that call the one gate of pointer typing. */
const GATED_FUNCTIONS = [
  "src/cli/message-delivery.ts:pushTarget",
  "src/cli/message-delivery.ts:pushText",
  "src/sessions/lifecycle.ts:pointerWork",
  "src/sessions/lifecycle.ts:pointsToPane",
  "src/tick/due-mail.ts:dueMail",
];

/**
 * The function that gives each typing function its target, by call. A typing function that does
 * not call its gate is a new, unguarded writer, so the check below fails for it.
 */
const GUARDS: Readonly<Record<string, string>> = {
  "src/cli/message-delivery.ts:pushIdle": "pushTarget",
  "src/cli/messages.ts:typeInto": "paneTarget",
  "src/cli/messages.ts:typePane": "typeInto",
  "src/sessions/lifecycle.ts:typeBackstop": "pointerWork",
  "src/tick/tl-wake.ts:wakeParent": "dueMail",
  "src/tick/tl-wake.ts:wakeParentsWithMail": "wakeParent",
};

/** Source text that each gate must keep: the em exclusion itself. */
const GATE_TEXT: readonly { path: string; text: string }[] = [
  { path: "src/cli/messages.ts", text: 'store.operatorOn && r.role === "em"' },
  { path: "src/sessions/lifecycle.ts", text: 'row.role !== "em" || row.status === "gone"' },
  { path: "src/sessions/lifecycle.ts", text: 'return m.from_addr === "owner";' },
];

const TYPING_NAMES = new Set(["typeInto", "typeIntoRow"]);

function enclosing(node: ts.Node, file: ts.SourceFile): string {
  for (let n: ts.Node | undefined = node; n !== undefined; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name)
      return n.name.getText(file);
    if (
      ts.isVariableDeclaration(n) &&
      n.initializer !== undefined &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    )
      return n.name.getText(file);
  }
  return "<top>";
}

/** Each `path:function` that names a typing function or the gate, and what each function calls. */
function namers(
  path: string,
  source: string,
): { typing: Set<string>; gated: Set<string>; calls: Map<string, Set<string>> } {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const typing = new Set<string>();
  const gated = new Set<string>();
  const calls = new Map<string, Set<string>>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const callee = ts.isPropertyAccessExpression(n.expression)
        ? n.expression.name.text
        : n.expression.getText(file);
      const where = `${path}:${enclosing(n, file)}`;
      calls.set(where, (calls.get(where) ?? new Set<string>()).add(callee));
    }
    if (ts.isIdentifier(n)) {
      const where = `${path}:${enclosing(n, file)}`;
      if (TYPING_NAMES.has(n.text)) typing.add(where);
      if (n.text === "pointsToPane") gated.add(where);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  // An import of a typing function, aliased or not, counts as naming it in the file.
  file.forEachChild((n) => {
    if (!ts.isImportDeclaration(n)) return;
    const text = n.importClause?.getText(file) ?? "";
    if ([...TYPING_NAMES].some((t) => new RegExp(`\\b${t}\\b`).test(text)))
      typing.add(`${path}:<top>`);
  });
  return { typing, gated, calls };
}

function stray(path: string, source: string): string[] {
  return [...namers(path, source).typing].filter((w) => !(w in TYPING_FUNCTIONS));
}

/** The typing functions that call no gate: those are writers with no em exclusion. */
function unguarded(path: string, source: string): string[] {
  const { calls } = namers(path, source);
  return Object.entries(GUARDS)
    .filter(([where, gate]) => where.startsWith(`${path}:`) && !calls.get(where)?.has(gate))
    .map(([where]) => where);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

const root = join(import.meta.dir, "../../..");

test("only the listed functions of src name a typing function, and the gate stays in place", () => {
  const typing = new Set<string>();
  const gated = new Set<string>();
  for (const f of sourceFiles(join(root, "src"))) {
    const source = readFileSync(f, "utf8");
    // A file that names neither a typing function nor the gate needs no syntax tree.
    if (!/typeInto|pointsToPane/.test(source)) continue;
    const found = namers(f.slice(root.length + 1), source);
    for (const w of found.typing) typing.add(w);
    for (const w of found.gated) gated.add(w);
  }
  expect([...typing].filter((w) => !(w in TYPING_FUNCTIONS))).toEqual([]);
  expect(Object.keys(TYPING_FUNCTIONS).filter((w) => !typing.has(w))).toEqual([]);
  expect([...gated].sort()).toEqual(expect.arrayContaining([...GATED_FUNCTIONS].sort()));
  for (const f of new Set(Object.keys(GUARDS).map((w) => w.split(":")[0] ?? "")))
    expect(unguarded(f, readFileSync(join(root, f), "utf8"))).toEqual([]);
  for (const g of GATE_TEXT) expect(readFileSync(join(root, g.path), "utf8")).toContain(g.text);
  // The em branch of the gate is the owner's line only.
  const gate = readFileSync(join(root, "src/sessions/lifecycle.ts"), "utf8");
  expect(gate).toContain('return m.from_addr === "owner";');
});

test("an extra writer in a listed file and an aliased writer in a new file are both rejected", () => {
  const extra = `import { typeIntoRow } from "./pane-typing.ts";
    export async function pushIdle() { await typeIntoRow(); }
    export async function tellEmDirect() { await typeIntoRow(); }`;
  expect(stray("src/cli/message-delivery.ts", extra)).toEqual([
    "src/cli/message-delivery.ts:tellEmDirect",
  ]);
  const aliased = `import { typeIntoRow as write } from "../cli/pane-typing.ts";
    const go = write;
    export const nudge = async () => { await go(); };`;
  expect(stray("src/tick/new-nudge.ts", aliased)).toEqual(["src/tick/new-nudge.ts:<top>"]);
  // An unconditional write inside a listed function: it no longer asks its gate for the target.
  const open = `export async function pushIdle(deps, row) { await typeIntoRow(deps, row); }`;
  expect(unguarded("src/cli/message-delivery.ts", open)).toEqual([
    "src/cli/message-delivery.ts:pushIdle",
  ]);
  const viaDeps = `export async function sneak(life) { await life.typeInto(); }`;
  expect(stray("src/tick/sneak.ts", viaDeps)).toEqual(["src/tick/sneak.ts:sneak"]);
});
