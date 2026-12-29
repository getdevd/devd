/** Every tracker of a connection reads the same teams, so the change query covers them all. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { ChangedCards } from "../../../src/tick/changed-cards.ts";
import {
  buildConnection,
  type ConnectionConfig,
  type OpenConnection,
  selectConnection,
} from "../../../src/trackers/cards.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";
import { sharedReads } from "../../../src/trackers/shared-reads.ts";
import { connectionWithoutProject } from "../../../src/trackers/stage.ts";
import type { TrackerFactory } from "../../../src/trackers/tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const OLD = "old text";
const NEW = "new text, edited outside devd";

const STATES = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-done", name: "Done", type: "completed" },
];
type Vars = Record<string, unknown> & {
  team?: string;
  id?: string;
  filter?: {
    team: { key: { in?: string[]; eq?: string } };
    state: { id: { in: string[] } };
    updatedAt?: { gt: string };
  };
};
type Row = { id: string; team: string; text: string; updatedAt: number };

function config(owns = { teams: ["AGX"] }, extra: Record<string, unknown> = {}) {
  return Config.parse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "MOX",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c", teams: ["MOX", "AGX"], owns }, ...extra },
  });
}

/** A fake Linear: a change query answers the cards of the filter's teams updated after its time. */
function server(rows: Row[]) {
  const filters: NonNullable<Vars["filter"]>[] = [];
  const listed: NonNullable<Vars["filter"]>[] = [];
  const issue = (r: Row) => ({
    identifier: r.id,
    title: `card ${r.id}`,
    url: `https://linear.test/${r.id}`,
    sortOrder: 1,
    priority: 0,
    updatedAt: new Date(r.updatedAt).toISOString(),
    state: STATES[0],
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
  });
  const teamsOf = (v: Vars) => v.filter?.team.key.in ?? [v.filter?.team.key.eq ?? ""];
  const handlers: Record<string, (v: Vars) => unknown> = {
    DevdStates: () => ({ teams: { nodes: [{ states: { nodes: STATES } }] } }),
    DevdCards: (v) => {
      if (v.filter !== undefined) filters.push(v.filter);
      const since = v.filter?.updatedAt === undefined ? 0 : Date.parse(v.filter.updatedAt.gt);
      const nodes = rows.filter((r) => teamsOf(v).includes(r.team) && r.updatedAt > since);
      return { issues: { nodes: nodes.map(issue), pageInfo: { hasNextPage: false } } };
    },
    DevdCardTimes: (v) => {
      if (v.filter !== undefined) listed.push(v.filter);
      const nodes = rows.filter((r) => teamsOf(v).includes(r.team));
      return {
        issues: {
          nodes: nodes.map((r) => ({
            identifier: r.id,
            updatedAt: new Date(r.updatedAt).toISOString(),
          })),
          pageInfo: { hasNextPage: false },
        },
      };
    },
    DevdCard: (v) => {
      const row = rows.find((r) => r.id === v.id);
      const comments = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      return {
        issue: row === undefined ? null : { ...issue(row), description: row.text, comments },
      };
    },
  };
  const send = async (query: string, variables: Vars): Promise<unknown> => {
    const op = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    const handler = handlers[op];
    if (handler === undefined) throw new Error(`unexpected request ${op}`);
    return handler(variables);
  };
  return { send, filters, listed };
}

const teamsNamed = (f: NonNullable<Vars["filter"]>) => f.team.key.in ?? [f.team.key.eq ?? ""];

describe("one scope per connection", () => {
  test("the change query names every listed team, whoever asks first", async () => {
    const cfg = config();
    const stage = connectionWithoutProject(cfg, "c");
    const project = selectConnection(cfg, "p");
    expect(stage).not.toBeNull();
    expect(project.ok).toBe(true);
    if (stage === null || !project.ok) return;
    for (const connection of [stage.connection, project.value.connection]) {
      const srv = server([]);
      const t = createLinearTracker(connection, srv.send);
      await t.cardsInStates(["s-todo"], START);
      expect(srv.filters.map(teamsNamed)).toEqual([["MOX", "AGX"]]);
    }
  });

  test("a project without teams keeps the connection's own team", () => {
    const cfg = Config.parse({
      connections: config().connections,
      projects: { p: { repo: "/r", connection: "c" } },
    });
    const stage = connectionWithoutProject(cfg, "c");
    expect(stage?.connection.kind === "linear" && stage.connection.teams).toBeFalsy();
  });
});

/** A pass over the real cache and the real trackers of the stage and the project connection. */
function rig(rows: Row[]) {
  const cfg = config();
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const srv = server(rows);
  const factory: TrackerFactory = (_n, connection) => createLinearTracker(connection, srv.send);
  const env = { K: "key" };
  async function pass() {
    const calls = new TickCalls(clock);
    calls.cardCache = new ChangedCards(store, clock, clock.now());
    const wrapped = calls.tracker(factory);
    const stage = connectionWithoutProject(cfg, "c");
    const project = selectConnection(cfg, "p");
    if (stage === null || !project.ok) throw new Error("no connection");
    const first = buildConnection(cfg, stage, env, wrapped);
    const second = buildConnection(cfg, project.value, env, wrapped);
    if (!first.ok || !second.ok) throw new Error("cannot open");
    // The stage reads a MOX card first; the groom then reads the AGX card.
    await first.value.tracker.card(LinearId.parse("MOX-1"));
    const agx = await second.value.tracker.card(LinearId.parse("AGX-1"));
    calls.cardCache.report(store);
    return { agx, calls, first: first.value, second: second.value };
  }
  return { store, clock, srv, pass, rows };
}

const baseRows = (): Row[] => [
  { id: "MOX-1", team: "MOX", text: "mox", updatedAt: START - 10 * MIN },
  { id: "AGX-1", team: "AGX", text: OLD, updatedAt: START - 10 * MIN },
];

describe("an edited card of a listed team", () => {
  test("is read again in the same pass and the next, with no cache defect", async () => {
    const w = rig(baseRows());
    const first = await w.pass();
    expect(first.agx.ok && first.agx.value.description).toBe(OLD);
    w.clock.advance(MIN);
    const agx = w.rows[1];
    if (agx === undefined) throw new Error("no row");
    agx.text = NEW;
    agx.updatedAt = w.clock.now() - 10_000;
    const second = await w.pass();
    expect(second.agx.ok && second.agx.value.description).toBe(NEW);
    w.clock.advance(MIN);
    const third = await w.pass();
    expect(third.agx.ok && third.agx.value.description).toBe(NEW);
    expect(w.store.eventsOfKind("tick.cache-defect")).toHaveLength(0);
  });
});

type Who = "stage" | "p";

/** The ids of the cards a tracker reads from its open states. */
async function openCardIds(open: OpenConnection): Promise<string[]> {
  const states = await open.tracker.states();
  if (!states.ok) throw new Error("no states");
  const ids = states.value.filter((st) => st.type !== "completed").map((st) => st.id);
  const cards = await open.tracker.cardsInStates(ids);
  if (!cards.ok) throw new Error("no cards");
  return cards.value.map((c) => c.id).sort();
}

/** The connection a tracker is opened from: the stage's, or the project's. */
function selected(cfg: ReturnType<typeof config>, who: Who): ConnectionConfig {
  const sel = who === "stage" ? connectionWithoutProject(cfg, "c") : selectConnection(cfg, "p");
  if (sel === null) throw new Error("no connection");
  if ("ok" in sel) {
    if (!sel.ok) throw new Error("no connection");
    return sel.value;
  }
  return sel;
}

describe("two projects of one connection", () => {
  const two = () =>
    config({ teams: ["AGX"] }, { q: { repo: "/r", connection: "c", teams: ["MOX", "OTH"] } });

  test("every tracker of the connection reads the union of their teams", () => {
    const cfg = two();
    const b = selectConnection(cfg, "q");
    const all = [selected(cfg, "stage").connection, selected(cfg, "p").connection];
    if (b.ok) all.push(b.value.connection);
    for (const c of all) expect(c.kind === "linear" && c.teams).toEqual(["MOX", "AGX", "OTH"]);
  });

  test("shared reads and the audit listing hold the union, whichever tracker opens first", async () => {
    const cfg = two();
    const orders: Who[][] = [
      ["stage", "p"],
      ["p", "stage"],
    ];
    const rows: Row[] = [
      { id: "MOX-1", team: "MOX", text: "m", updatedAt: START - MIN },
      { id: "AGX-1", team: "AGX", text: "a", updatedAt: START - MIN },
      { id: "OTH-1", team: "OTH", text: "o", updatedAt: START - MIN },
    ];
    const everyone = ["AGX-1", "MOX-1", "OTH-1"];
    for (const order of orders) {
      const srv = server(rows);
      const clock = new FakeClock(START);
      const opened = Store.open(join(tempDir(), "devd.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const calls = new TickCalls(clock);
      calls.cardCache = new ChangedCards(opened.value, clock, clock.now());
      const factory = calls.tracker(
        sharedReads((_n, connection) => createLinearTracker(connection, srv.send)),
      );
      for (const who of order) {
        const open = buildConnection(cfg, selected(cfg, who), { K: "k" }, factory);
        if (!open.ok) throw new Error("cannot open");
        expect(await openCardIds(open.value)).toEqual(everyone);
      }
      await calls.auditCache();
      const audited = srv.listed.map((f) => [...teamsNamed(f)].sort());
      expect(audited).toEqual([["AGX", "MOX", "OTH"]]);
    }
  });

  test("a write to a card of a team outside owns is refused in both orders", async () => {
    const cfg = two();
    for (const who of ["stage", "p"] satisfies Who[]) {
      const srv = server([{ id: "MOX-1", team: "MOX", text: "t", updatedAt: START }]);
      const open = buildConnection(cfg, selected(cfg, who), { K: "k" }, (_n, c) =>
        createLinearTracker(c, srv.send),
      );
      if (!open.ok) throw new Error("cannot open");
      const res = await open.value.tracker.updateCard(LinearId.parse("MOX-1"), {
        description: "x",
      });
      expect(res.ok).toBe(false);
    }
  });
});
