import { describe, expect, test } from "bun:test";
import {
  type FieldNode,
  type FragmentDefinitionNode,
  type FragmentSpreadNode,
  type InlineFragmentNode,
  Kind,
  type OperationDefinitionNode,
  parse,
  print,
  type SelectionNode,
  type SelectionSetNode,
} from "graphql";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const ID = LinearId.parse("MOX-7");
const M2 = "M2 Unattended loop";

const issue = (milestone: { id: string; name: string } | null, identifier = "MOX-7") => ({
  identifier,
  title: "T",
  url: "https://linear.test/x",
  sortOrder: 1,
  priority: 0,
  state: { id: "s1", name: "Todo" },
  projectMilestone: milestone,
  inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
});
const noComments = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
const page = (names: [string, string][], next: string | null) => ({
  issue: {
    id: "uuid-7",
    project: {
      projectMilestones: {
        nodes: names.map(([id, name]) => ({ id, name })),
        pageInfo: { hasNextPage: next !== null, endCursor: next },
      },
    },
  },
});
const updated = (milestone: { id: string; name: string } | null) => ({
  issueUpdate: { success: true, issue: issue(milestone) },
});

function rig(answer: (query: string, variables: Record<string, unknown>) => unknown) {
  const sent: { query: string; variables: Record<string, unknown> }[] = [];
  const send: Send = async (query, variables) => {
    sent.push({ query, variables });
    return answer(query, variables);
  };
  return { sent, tracker: createLinearTracker(connection, send) };
}

const ROOT = "Mutation";

/** A route to the field counts when no directive blocks it; a variable condition cannot be known. */
function fieldActive(node: FieldNode): boolean {
  for (const d of node.directives ?? []) {
    const name = d.name.value;
    if (name !== "skip" && name !== "include") continue;
    const arg = d.arguments?.find((a) => a.name.value === "if")?.value;
    if (arg?.kind !== Kind.BOOLEAN) return false;
    if (arg.value === (name === "skip")) return false;
  }
  return true;
}

const hasGate = (node: FragmentSpreadNode | InlineFragmentNode) =>
  (node.directives ?? []).some((d) => d.name.value === "skip" || d.name.value === "include");

/** Finds a cycle among the fragments the operation can reach, in any selection and with any directive. */
function cycleIn(
  set: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  stack: string[],
  done: Set<string>,
): string | null {
  for (const sel of set.selections) {
    const found =
      sel.kind === Kind.FRAGMENT_SPREAD
        ? spreadCycle(sel, fragments, stack, done)
        : sel.selectionSet && cycleIn(sel.selectionSet, fragments, stack, done);
    if (found) return found;
  }
  return null;
}

function spreadCycle(
  sel: FragmentSpreadNode,
  fragments: Map<string, FragmentDefinitionNode>,
  stack: string[],
  done: Set<string>,
): string | null {
  const name = sel.name.value;
  const frag = fragments.get(name);
  if (frag === undefined) return `unknown fragment ${name}`;
  if (stack.includes(name)) return `fragment cycle at ${name}`;
  if (done.has(name)) return null;
  const found = cycleIn(frag.selectionSet, fragments, [...stack, name], done);
  done.add(name);
  return found;
}

/** The selection set a fragment route leads into, or null when a directive or type blocks it. */
function routeInto(
  sel: SelectionNode,
  fragments: Map<string, FragmentDefinitionNode>,
): SelectionSetNode | null {
  if (sel.kind === Kind.FRAGMENT_SPREAD) {
    const frag = fragments.get(sel.name.value);
    const open = frag !== undefined && !hasGate(sel) && frag.typeCondition.name.value === ROOT;
    return open ? frag.selectionSet : null;
  }
  if (sel.kind !== Kind.INLINE_FRAGMENT) return null;
  const cond = sel.typeCondition?.name.value;
  return hasGate(sel) || (cond !== undefined && cond !== ROOT) ? null : sel.selectionSet;
}

/** The active root `issueUpdate` fields: only the root selection set, and fragments that gate nothing. */
function rootFields(
  set: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
): FieldNode[] {
  const out: FieldNode[] = [];
  for (const sel of set.selections) {
    if (sel.kind === Kind.FIELD) {
      if (sel.name.value === "issueUpdate" && fieldActive(sel)) out.push(sel);
      continue;
    }
    const into = routeInto(sel, fragments);
    if (into !== null) out.push(...rootFields(into, fragments));
  }
  return out;
}

/** Checks the variable definitions and the arguments of every active root issueUpdate. */
function bindingProblem(
  op: OperationDefinitionNode,
  fragments: Map<string, FragmentDefinitionNode>,
): string | null {
  const vars = (op.variableDefinitions ?? []).map(
    (v) => `${v.variable.name.value}: ${print(v.type)}`,
  );
  for (const want of ["id: String!", "milestone: String"]) {
    if (!vars.includes(want)) return `variables are ${vars.join(", ")}`;
  }
  const fields = rootFields(op.selectionSet, fragments);
  if (fields.length === 0) return "no active root issueUpdate";
  for (const f of fields) {
    const args = (f.arguments ?? []).map(print).join(", ");
    if (args !== "id: $id, input: { projectMilestoneId: $milestone }")
      return `arguments are ${args}`;
  }
  return null;
}

/** Returns why the query is not the bound milestone update, or null when it is. */
function boundProblem(query: string): string | null {
  const doc = parse(query);
  const ops = doc.definitions.filter(
    (d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION,
  );
  const op = ops[0];
  if (ops.length !== 1 || op === undefined) return `expected one operation, got ${ops.length}`;
  if (op.operation !== "mutation") return `operation is a ${op.operation}`;
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const d of doc.definitions) {
    if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, d);
  }
  const cycle = cycleIn(op.selectionSet, fragments, [], new Set());
  if (cycle !== null) return cycle;
  return bindingProblem(op, fragments);
}

/** The mutation takes `$milestone` and passes it as the issue's projectMilestoneId, for the card `$id`. */
function expectBound(query: string): void {
  expect(boundProblem(query)).toBeNull();
}

const updates = (sent: { query: string; variables: Record<string, unknown> }[]) =>
  sent.filter((s) => s.query.includes("issueUpdate"));

describe("Linear milestone read", () => {
  test("card() and cardsInStates() carry the milestone name or null", async () => {
    const withIt = issue({ id: "m1", name: M2 });
    const without = issue(null, "MOX-8");
    const { tracker, sent } = rig((q) =>
      q.includes("issues(first")
        ? { issues: { nodes: [withIt, without], pageInfo: { hasNextPage: false } } }
        : { issue: { ...withIt, description: "d", comments: noComments } },
    );
    const one = await tracker.card(ID);
    expect(one.ok && one.value.milestone).toBe(M2);
    const many = await tracker.cardsInStates(["s1"]);
    expect(many.ok && many.value.map((c) => c.milestone)).toEqual([M2, null]);
    expect(sent.every((s) => s.query.includes("projectMilestone"))).toBe(true);
  });

  test("a card without the field in the response has no milestone", async () => {
    const { projectMilestone: _, ...bare } = issue(null);
    const { tracker } = rig(() => ({
      issue: { ...bare, description: null, comments: noComments },
    }));
    const res = await tracker.card(ID);
    expect(res.ok && res.value.milestone).toBeNull();
  });
});

describe("Linear setMilestone", () => {
  const twoPages = (q: string, v: Record<string, unknown>) => {
    if (q.includes("issueUpdate")) return updated({ id: "m-target", name: M2 });
    return v.after === null ? page([["m-a", "Backlog"]], "cur1") : page([["m-target", M2]], null);
  };

  test("finds a match on page 2 and sends one update with its id", async () => {
    const { tracker, sent } = rig(twoPages);
    expect(tracker.setMilestone).toBeDefined();
    const res = await tracker.setMilestone(ID, M2);
    expect(res.ok && res.value.milestone).toBe(M2);
    expect(updates(sent)).toHaveLength(1);
    expect(updates(sent)[0]?.variables).toMatchObject({ id: ID, milestone: "m-target" });
    expectBound(updates(sent)[0]?.query ?? "");
    expect(sent[1]?.variables.after).toBe("cur1");
  });

  test("a duplicate pair split over two pages is ambiguous", async () => {
    const { tracker, sent } = rig((_q, v) =>
      v.after === null ? page([["m1", M2]], "cur1") : page([["m2", M2]], null),
    );
    expect(tracker.setMilestone).toBeDefined();
    const res = await tracker.setMilestone(ID, M2);
    expect(!res.ok && res.error.kind).toBe("bad-response");
    expect(!res.ok && res.error.kind === "bad-response" && res.error.detail).toContain("ambiguous");
    expect(updates(sent)).toHaveLength(0);
  });

  test("null clears with a null milestone", async () => {
    const { tracker, sent } = rig((q) =>
      q.includes("issueUpdate") ? updated(null) : page([], null),
    );
    expect(tracker.setMilestone).toBeDefined();
    const res = await tracker.setMilestone(ID, null);
    expect(res.ok && res.value.milestone).toBeNull();
    expect(updates(sent)).toHaveLength(1);
    expect(updates(sent)[0]?.variables).toEqual({ id: ID, milestone: null });
    expectBound(updates(sent)[0]?.query ?? "");
  });

  test("clearing a card with no project is an error and sends no update", async () => {
    const { tracker, sent } = rig(() => ({ issue: { id: "uuid-7", project: null } }));
    expect(tracker.setMilestone).toBeDefined();
    const res = await tracker.setMilestone(ID, null);
    expect(res.ok).toBe(false);
    expect(updates(sent)).toHaveLength(0);
  });

  test("no match lists the available names and sends no update", async () => {
    const { tracker, sent } = rig(() =>
      page(
        [
          ["m1", M2],
          ["m2", "M3"],
        ],
        null,
      ),
    );
    expect(tracker.setMilestone).toBeDefined();
    const res = await tracker.setMilestone(ID, "Nope");
    const detail = !res.ok && res.error.kind === "bad-response" ? res.error.detail : "";
    expect(detail).toContain(M2);
    expect(detail).toContain("M3");
    expect(updates(sent)).toHaveLength(0);
  });

  test("a name that differs only in case does not match", async () => {
    const { tracker, sent } = rig(() => page([["m1", M2]], null));
    expect(tracker.setMilestone).toBeDefined();
    const res = await tracker.setMilestone(ID, M2.toLowerCase());
    expect(tracker.setMilestone).toBeDefined();
    expect(res.ok).toBe(false);
    expect(updates(sent)).toHaveLength(0);
  });

  test("a card with no project is an error and sends no update", async () => {
    const { tracker, sent } = rig(() => ({ issue: { id: "uuid-7", project: null } }));
    expect(tracker.setMilestone).toBeDefined();
    const res = await tracker.setMilestone(ID, M2);
    expect(tracker.setMilestone).toBeDefined();
    expect(!res.ok && res.error.kind === "request-failed" && res.error.detail).toContain(
      "no project",
    );
    expect(updates(sent)).toHaveLength(0);
  });
});

describe("expectBound", () => {
  const HEAD = "mutation M($id: String!, $milestone: String)";
  const callWith = (dir: string) =>
    `issueUpdate(id: $id, input: { projectMilestoneId: $milestone }) ${dir} { success }`;
  const CALL = callWith("");
  const mut = (body: string, extra = "") => `${HEAD} { ${body} } ${extra}`;
  const rejects = (q: string, why = "") => expect(boundProblem(q)).toContain(why);
  const accepts = (q: string) => expect(boundProblem(q)).toBeNull();

  test("accepts the real mutation the milestone tests send", async () => {
    const { tracker, sent } = rig((q) =>
      q.includes("issueUpdate") ? updated(null) : page([], null),
    );
    await tracker.setMilestone(ID, null);
    expect(updates(sent)).toHaveLength(1);
    accepts(updates(sent)[0]?.query ?? "");
    accepts(mut(CALL));
  });

  test("rejects issueUpdate that no active root route reaches", () => {
    rejects(mut("other", `fragment F on Mutation { ${CALL} }`));
    rejects(mut(callWith("@skip(if: true)")));
    rejects(mut("...F @skip(if: true)", `fragment F on Mutation { ${CALL} }`));
    rejects(mut(`... on Mutation @skip(if: true) { ${CALL} }`));
    rejects(mut(CALL, "").replace("mutation M", "mutation A { x } mutation M"));
    rejects("fragment F on Mutation { x }");
  });

  test("rejects a query and a nested issueUpdate", () => {
    rejects(`query Q($id: String!, $milestone: String) { ${CALL} }`);
    rejects(mut(`wrap { ${CALL} }`));
  });

  test("applies skip and include on the field itself", () => {
    const withDir = (d: string) => mut(callWith(d));
    rejects(withDir("@skip(if: true)"));
    rejects(withDir("@include(if: false)"));
    accepts(withDir("@skip(if: false)"));
    accepts(withDir("@include(if: true)"));
    rejects(
      withDir("@skip(if: $v)").replace("$milestone: String)", "$milestone: String, $v: Boolean!)"),
      "no active root",
    );
    rejects(
      withDir("@include(if: $v)").replace(
        "$milestone: String)",
        "$milestone: String, $v: Boolean!)",
      ),
      "no active root",
    );
  });

  test("a variable condition on a spread or inline fragment rejects", () => {
    const head = HEAD.replace("$milestone: String)", "$milestone: String, $v: Boolean!)");
    rejects(`${head} { ...F @skip(if: $v) } fragment F on Mutation { ${CALL} }`, "no active root");
    rejects(`${head} { ... on Mutation @include(if: $v) { ${CALL} } }`, "no active root");
  });

  test("rejects direct and indirect fragment cycles without looping", () => {
    rejects(mut(`...A ${CALL}`, "fragment A on Mutation { ...A }"), "cycle");
    rejects(
      mut(`...A ${CALL}`, "fragment A on Mutation { ...B } fragment B on Mutation { ...A }"),
      "cycle",
    );
  });

  test("a gated route rejects only that route", () => {
    accepts(
      mut(
        `${CALL} other @skip(if: true) ...F @skip(if: true)`,
        `fragment F on Mutation { ${CALL} }`,
      ),
    );
    accepts(
      mut(
        `...F ...G @skip(if: true)`,
        `fragment F on Mutation { ${CALL} } fragment G on Mutation { ${CALL} }`,
      ),
    );
    accepts(mut(`${CALL} skipped: ${callWith("@skip(if: true)")}`));
    accepts(mut(`skipped: ${callWith("@include(if: false)")} ${CALL}`));
    accepts(mut(CALL, `fragment U on Mutation { ${callWith("@skip(if: true)")} }`));
  });

  test("a cycle counts only when the operation reaches it, gated or not", () => {
    rejects(mut(`...A @skip(if: true) ${CALL}`, "fragment A on Mutation { ...A }"));
    accepts(mut(CALL, "fragment A on Mutation { ...B } fragment B on Mutation { ...A }"));
  });

  test("the root type is Mutation", () => {
    rejects(mut("...F", `fragment F on Query { ${CALL} }`));
    rejects(mut(`... on Query { ${CALL} }`));
    accepts(mut("...F", `fragment F on Mutation { ${CALL} }`));
    accepts(mut(`... on Mutation { ${CALL} }`));
    accepts(mut(`... { ${CALL} }`));
  });
});
