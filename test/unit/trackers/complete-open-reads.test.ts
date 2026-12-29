import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";
import { sharedReads } from "../../../src/trackers/shared-reads.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "MOX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

const STATES = [
  { id: "st-todo", name: "Todo", type: "unstarted" },
  { id: "st-prog", name: "In Progress", type: "started" },
  { id: "st-review", name: "In Review", type: "started" },
  { id: "st-done", name: "Done", type: "completed" },
  { id: "st-canceled", name: "Canceled", type: "canceled" },
];
const OPEN = ["st-todo", "st-prog", "st-review"];

const StateFilter = z.object({ state: z.object({ id: z.object({ in: z.array(z.string()) }) }) });

type Sent = { query: string; variables: Record<string, unknown> };

const issue = (n: number, stateId: string) => {
  const state = STATES.find((s) => s.id === stateId);
  return {
    identifier: `MOX-${n}`,
    title: `card ${n}`,
    url: `https://linear.test/MOX-${n}`,
    sortOrder: n,
    priority: 0,
    state: { id: stateId, name: state?.name ?? "?" },
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
  };
};

/** A fake Linear transport: the team's states, 600 open cards in pages of 250. */
function transport() {
  const sent: Sent[] = [];
  const cards = Array.from({ length: 600 }, (_, i) => issue(i + 1, OPEN[i % OPEN.length] ?? ""));
  const send = async (query: string, variables: Record<string, unknown>) => {
    sent.push({ query, variables });
    if (query.includes("DevdStates")) return { teams: { nodes: [{ states: { nodes: STATES } }] } };
    if (query.includes("DevdCards")) {
      const filter = StateFilter.parse(variables.filter);
      const wanted = new Set(filter.state.id.in);
      const all = cards.filter((c) => wanted.has(c.state.id));
      const from = variables.after === null ? 0 : Number(variables.after);
      const nodes = all.slice(from, from + 250);
      const more = from + 250 < all.length;
      return {
        issues: {
          nodes,
          pageInfo: { hasNextPage: more, endCursor: more ? `${from + 250}` : null },
        },
      };
    }
    throw new Error(`unexpected query: ${query}`);
  };
  return { send, sent };
}

const cardsSent = (sent: Sent[]) => sent.filter((s) => s.query.includes("DevdCards"));

describe("the open read reads every page", () => {
  test("600 open cards over 3 pages: all are read, subsets send nothing, openCard finds page 3", async () => {
    const { send, sent } = transport();
    const shared = sharedReads(() => createLinearTracker(connection, send));
    const open = () => shared("c", connection, "k");
    await open().states();
    const all = await open().cardsInStates(OPEN);
    expect(all.ok && all.value.length).toBe(600);
    expect(cardsSent(sent)).toHaveLength(3);
    for (const subset of [["st-todo"], ["st-prog", "st-review"], OPEN]) {
      const got = await open().cardsInStates(subset);
      expect(got.ok && got.value.length).toBe(200 * subset.length);
    }
    expect(cardsSent(sent)).toHaveLength(3);
    // MOX-600 is the last card of page 3.
    const found = await open().openCard?.(LinearId.parse("MOX-600"));
    expect(found?.id).toBe(LinearId.parse("MOX-600"));
    expect(sent).toHaveLength(4);
  });

  test("a Done read with updatedSince sends the time filter with the Done state id only", async () => {
    const sent: Sent[] = [];
    const send = async (query: string, variables: Record<string, unknown>) => {
      sent.push({ query, variables });
      return { issues: { nodes: [], pageInfo: { hasNextPage: false } } };
    };
    const since = Date.UTC(2026, 10, 8);
    await createLinearTracker(connection, send).cardsInStates(["st-done"], since);
    expect(sent[0]?.variables.filter).toEqual({
      team: { key: { eq: "MOX" } },
      state: { id: { in: ["st-done"] } },
      updatedAt: { gt: "2026-11-08T00:00:00.000Z" },
    });
  });
});

describe("doneAmong", () => {
  test("300 ids send 2 requests with the team key, the Done state id and the numbers", async () => {
    const sent: Sent[] = [];
    const answers = [
      { issues: { nodes: [{ identifier: "MOX-7" }, { identifier: "MOX-200" }] } },
      { issues: { nodes: [{ identifier: "MOX-299" }] } },
    ];
    const send = async (query: string, variables: Record<string, unknown>) => {
      sent.push({ query, variables });
      return answers[sent.length - 1];
    };
    const ids = Array.from({ length: 300 }, (_, i) => LinearId.parse(`MOX-${i + 1}`));
    const res = await createLinearTracker(connection, send).doneAmong?.(ids, "st-done");
    expect(res?.ok && res.value).toEqual(
      ["MOX-7", "MOX-200", "MOX-299"].map((id) => LinearId.parse(id)),
    );
    expect(sent).toHaveLength(2);
    const flat = (s: string) => s.replace(/\s+/g, " ");
    for (const s of sent) {
      expect(flat(s.query)).toContain("team: { key: { eq: $team } }");
      expect(flat(s.query)).toContain("number: { in: $numbers }");
      expect(flat(s.query)).toContain("state: { id: { eq: $done } }");
      expect(s.variables.team).toBe("MOX");
      expect(s.variables.done).toBe("st-done");
    }
    expect(sent[0]?.variables.numbers).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
    expect(sent[1]?.variables.numbers).toEqual(Array.from({ length: 50 }, (_, i) => i + 251));
  });
});
