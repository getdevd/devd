/** A project that lists several Linear teams reads them all, over a fake Linear server. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import {
  listBacklog,
  listCards,
  moveCard,
  type OpenConnection,
  openConnection,
  readOpenCards,
  showCard,
} from "../../../src/trackers/cards.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_800_000_000_000);
const base: Connection = {
  kind: "linear",
  workspace: "w",
  team: "FRX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const multi: Connection = { ...base, teams: ["FRX", "AGX"] };

type St = { id: string; name: string; type: string };
const FRX_STATES: St[] = [
  { id: "frx-back", name: "Backlog", type: "backlog" },
  { id: "frx-todo", name: "Todo", type: "unstarted" },
  { id: "frx-prog", name: "In Progress", type: "started" },
  { id: "frx-rev", name: "In Review", type: "started" },
  { id: "frx-done", name: "Done", type: "completed" },
];
// AGX names its states differently and has other ids.
const AGX_STATES: St[] = [
  { id: "agx-back", name: "Icebox", type: "backlog" },
  { id: "agx-todo", name: "Queued", type: "unstarted" },
  { id: "agx-prog", name: "Working", type: "started" },
  { id: "agx-rev", name: "Reviewing", type: "started" },
  { id: "agx-done", name: "Shipped", type: "completed" },
];

type Vars = Record<string, unknown> & {
  team?: string;
  id?: string;
  state?: string;
  filter?: { team: { key: { in?: string[]; eq?: string } }; state: { id: { in: string[] } } };
};
type Row = { id: string; team: string; state: string; rank: number };

/** A fake Linear: teams with states, cards, and id redirects. Records each request. */
function server(rows: Row[], opts: { redirects?: Record<string, string> } = {}) {
  const teams: Record<string, St[]> = { FRX: FRX_STATES, AGX: AGX_STATES };
  const sent: { query: string; variables: Vars }[] = [];
  const stateOf = (id: string): St => {
    for (const list of Object.values(teams)) for (const s of list) if (s.id === id) return s;
    throw new Error(`no state ${id}`);
  };
  const issue = (r: Row) => ({
    identifier: r.id,
    title: `card ${r.id}`,
    url: `https://linear.test/${r.id}`,
    sortOrder: r.rank,
    priority: 0,
    state: stateOf(r.state),
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
  });
  const redirect = (id: string | undefined) => opts.redirects?.[id ?? ""] ?? id;
  const handlers: Record<string, (v: Vars) => unknown> = {
    DevdStates: (v) => {
      const states = teams[v.team ?? ""];
      return { teams: { nodes: states === undefined ? [] : [{ states: { nodes: states } }] } };
    },
    DevdCards: (v) => {
      const keys = v.filter?.team.key.in ?? [v.filter?.team.key.eq];
      const ids = v.filter?.state.id.in ?? [];
      const nodes = rows.filter((r) => keys.includes(r.team) && ids.includes(r.state));
      return { issues: { nodes: nodes.map(issue), pageInfo: { hasNextPage: false } } };
    },
    DevdCard: (v) => {
      const row = rows.find((r) => r.id === redirect(v.id));
      const comments = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      return { issue: row === undefined ? null : { ...issue(row), description: "", comments } };
    },
    DevdMove: (v) => {
      const row = rows.find((r) => r.id === redirect(v.id));
      if (row === undefined) throw new Error("Entity not found");
      row.state = v.state ?? row.state;
      return { issueUpdate: { success: true, issue: issue(row) } };
    },
  };
  const send = async (query: string, variables: Vars): Promise<unknown> => {
    sent.push({ query, variables });
    const op = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    const handler = handlers[op];
    if (handler === undefined) throw new Error(`unexpected request ${op}`);
    return handler(variables);
  };
  return { send, sent, rows };
}

function rig(connection: Connection, srv: ReturnType<typeof server>) {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const open: OpenConnection = {
    name: "c",
    connection,
    tracker: createLinearTracker(connection, srv.send),
    redact: (t) => t,
  };
  return { store, open, cache: { store, clock } };
}

const rows = (): Row[] => [
  { id: "FRX-1", team: "FRX", state: "frx-todo", rank: 3 },
  { id: "AGX-1", team: "AGX", state: "agx-todo", rank: 1 },
  { id: "AGX-2", team: "AGX", state: "agx-back", rank: 2 },
  { id: "FRX-2", team: "FRX", state: "frx-back", rank: 4 },
];

describe("a project without teams", () => {
  test("reads one team with the requests it sent before", async () => {
    const srv = server(rows());
    const r = rig(base, srv);
    const list = await listCards(r.cache, r.open, false);
    expect(list.ok && list.value.map((c) => String(c.id))).toEqual(["FRX-1"]);
    const states = srv.sent.filter((s) => s.query.includes("DevdStates"));
    expect(states.map((s) => s.variables.team)).toEqual(["FRX"]);
    const cards = srv.sent.filter((s) => s.query.includes("DevdCards"));
    expect(cards.map((s) => s.variables.filter?.team)).toEqual(
      cards.map(() => ({ key: { eq: "FRX" } })),
    );
    expect(srv.sent[1]?.variables.filter?.team).toEqual({ key: { eq: "FRX" } });
  });

  test("teams equal to the connection team is the same read", async () => {
    const srv = server(rows());
    const r = rig({ ...base, teams: ["FRX"] }, srv);
    await listCards(r.cache, r.open, false);
    expect(srv.sent[1]?.variables.filter?.team).toEqual({ key: { eq: "FRX" } });
  });
});

describe("a project with teams FRX and AGX", () => {
  test("the backlog list holds both teams' cards once each, in rank order", async () => {
    const r = rig(multi, server(rows()));
    const list = await listBacklog(r.cache, r.open, undefined, true);
    expect(list.ok && list.value.map((c) => String(c.id))).toEqual(["AGX-2", "FRX-2"]);
  });

  test("the ready list holds a ready AGX card, whatever AGX calls the state", async () => {
    const r = rig(multi, server(rows()));
    const list = await listCards(r.cache, r.open, true, true);
    expect(list.ok && list.value.map((c) => String(c.id))).toEqual(["AGX-1", "FRX-1"]);
  });

  test("the plain list holds each team's cards once", async () => {
    const r = rig(multi, server(rows()));
    const list = await listCards(r.cache, r.open, false);
    expect(list.ok && list.value.map((c) => String(c.id)).sort()).toEqual(["AGX-1", "FRX-1"]);
  });

  test("the tick read selects the ready AGX card", async () => {
    const r = rig(multi, server(rows()));
    const read = await readOpenCards(r.cache, r.open);
    if (!read.ok) throw new Error(read.error.kind);
    const ready = await read.value.ready();
    expect(ready.ok && ready.value.map((c) => String(c.id))).toEqual(["AGX-1", "FRX-1"]);
    expect(read.value.inState("Todo").map(String).sort()).toEqual(["AGX-1", "FRX-1"]);
  });

  test("card show works for an AGX id and a FRX id", async () => {
    const r = rig(multi, server(rows()));
    for (const id of ["AGX-1", "FRX-1"]) {
      const shown = await showCard(r.cache, r.open, LinearId.parse(id));
      expect(shown.ok && String(shown.value.id)).toBe(id);
    }
  });

  test("an unknown listed team is a named error and no list", async () => {
    const r = rig({ ...base, teams: ["FRX", "NOPE"] }, server(rows()));
    const list = await listCards(r.cache, r.open, false);
    expect(list.ok).toBe(false);
    expect(JSON.stringify(list)).toContain("no team with key NOPE");
    const backlog = await listBacklog(r.cache, r.open);
    expect(backlog.ok).toBe(false);
  });

  test("the old id of a moved card shows the AGX card", async () => {
    const r = rig(multi, server(rows(), { redirects: { "FRX-9": "AGX-1" } }));
    const shown = await showCard(r.cache, r.open, LinearId.parse("FRX-9"));
    expect(shown.ok && String(shown.value.id)).toBe("AGX-1");
  });

  test("a card whose current team is not listed is refused, naming the team", async () => {
    const all = [...rows(), { id: "OTH-1", team: "OTH", state: "frx-todo", rank: 9 }];
    const r = rig(multi, server(all));
    const shown = await showCard(r.cache, r.open, LinearId.parse("OTH-1"));
    expect(shown.ok).toBe(false);
    expect(JSON.stringify(shown)).toContain("OTH");
  });

  test("moves send the AGX state ids for an AGX card, never the FRX ids", async () => {
    const srv = server(rows());
    const r = rig(multi, srv);
    const a = await moveCard(r.cache, r.open, LinearId.parse("AGX-1"), "in_progress");
    expect(a.ok && a.value.state).toBe("In Progress");
    const b = await moveCard(r.cache, r.open, LinearId.parse("AGX-1"), "done");
    expect(b.ok && b.value.state).toBe("Done");
    const sentStates = srv.sent
      .filter((s) => s.query.includes("DevdMove"))
      .map((s) => s.variables.state);
    expect(sentStates).toEqual(["agx-prog", "agx-done"]);
    const c = await moveCard(r.cache, r.open, LinearId.parse("FRX-1"), "done");
    expect(c.ok).toBe(true);
    expect(srv.sent.filter((s) => s.query.includes("DevdMove")).pop()?.variables.state).toBe(
      "frx-done",
    );
  });

  test("a move by the old id of a moved card uses the current team's ids", async () => {
    const srv = server(rows(), { redirects: { "FRX-9": "AGX-1" } });
    const r = rig(multi, srv);
    await moveCard(r.cache, r.open, LinearId.parse("FRX-9"), "done");
    expect(srv.sent.filter((s) => s.query.includes("DevdMove"))[0]?.variables.state).toBe(
      "agx-done",
    );
  });
});

describe("states of a team with its own names", () => {
  test("a review state stays apart from the in-progress state", async () => {
    const srv = server(rows());
    const r = rig(multi, srv);
    const a = await moveCard(r.cache, r.open, LinearId.parse("AGX-1"), "in_progress");
    const b = await moveCard(r.cache, r.open, LinearId.parse("AGX-1"), "in_review");
    expect(a.ok && b.ok).toBe(true);
    const sent = srv.sent.filter((s) => s.query.includes("DevdMove")).map((s) => s.variables.state);
    expect(sent).toEqual(["agx-prog", "agx-rev"]);
  });
});

describe("a singleton teams list", () => {
  test("refuses a card of an unlisted team like a longer list does", async () => {
    const all = [...rows(), { id: "OTH-1", team: "OTH", state: "frx-todo", rank: 9 }];
    const r = rig({ ...base, teams: ["FRX"] }, server(all));
    const shown = await showCard(r.cache, r.open, LinearId.parse("OTH-1"));
    expect(shown.ok).toBe(false);
    expect(JSON.stringify(shown)).toContain("OTH");
  });
});

describe("the project's teams reach its connection", () => {
  const config = (teams?: string[]) => {
    const parsed = Config.parse({
      connections: { c: base },
      projects: { p: { repo: "/r", connection: "c" } },
    });
    const own = parsed.projects?.p;
    if (own === undefined) throw new Error("no project p");
    const project = { ...own, ...(teams === undefined ? {} : { teams }) };
    return { ...parsed, projects: { p: project } };
  };
  const seen = (teams?: string[]) => {
    let got: Connection | undefined;
    const opened = openConnection(config(teams), "p", { K: "k" }, (_n, c) => {
      got = c;
      return createLinearTracker(c, async () => ({}));
    });
    expect(opened.ok).toBe(true);
    return got;
  };

  test("the config schema accepts teams, and refuses a repeated key", () => {
    const parse = (teams: string[]) =>
      Config.safeParse({
        connections: { c: base },
        projects: { p: { repo: "/r", connection: "c", teams } },
      }).success;
    expect(parse(["FRX", "AGX"])).toBe(true);
    expect(parse(["FRX", "FRX"])).toBe(false);
    expect(parse([""])).toBe(false);
  });

  test("a project with teams gives them to the tracker; without, the connection is unchanged", () => {
    expect(seen(["FRX", "AGX"])).toEqual({ ...base, teams: ["FRX", "AGX"] });
    expect(seen()).toEqual(base);
  });
});

describe("devd config set teams", () => {
  const w = () => {
    const home = homeWith({ projects: { devd: { repo: tempDir() } } });
    return home;
  };
  const set = (home: string, value: string) =>
    run(["config", "set", "--project", "devd", "teams", value], {
      home,
      clock,
      env: { DEVD_ROLE: "em" },
    });
  const file = (home: string) => Bun.file(join(home, ".devd", "config.json")).text();

  test("a list of team keys is stored", async () => {
    const home = w();
    const r = await set(home, '["FRX","AGX"]');
    expect(r.code).toBe(0);
    expect(JSON.parse(await file(home)).projects.devd.teams).toEqual(["FRX", "AGX"]);
  });

  test("a bad value or a duplicate key exits non-zero and changes nothing", async () => {
    const home = w();
    const before = await file(home);
    for (const bad of ['"FRX"', '["FRX",""]', '["FRX",1]', '["FRX","FRX"]', "[]", "nope"]) {
      const r = await set(home, bad);
      expect(r.code).not.toBe(0);
      expect(await file(home)).toBe(before);
    }
  });
});

describe("card create with teams set", () => {
  test("creates in the connection team and its backlog state", async () => {
    const sent: { query: string; variables: Record<string, unknown> }[] = [];
    const answers: unknown[] = [
      { teams: { nodes: [{ id: "uuid-frx", states: { nodes: FRX_STATES } }] } },
      {
        projects: {
          nodes: [
            {
              id: "proj-1",
              name: "P",
              projectMilestones: {
                nodes: [{ id: "ms-1", name: "M1" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          ],
        },
      },
      {
        issueCreate: {
          success: true,
          issue: {
            identifier: "FRX-7",
            title: "T",
            url: "u",
            sortOrder: 1,
            priority: 0,
            state: FRX_STATES[0],
            inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      },
    ];
    const send = async (query: string, variables: Record<string, unknown>) => {
      sent.push({ query, variables });
      return answers[sent.length - 1];
    };
    const res = await createLinearTracker(multi, send).createCard({
      title: "T",
      description: "D",
      project: "P",
      milestone: "M1",
    });
    expect(res.ok && String(res.value.id)).toBe("FRX-7");
    expect(sent[0]?.variables).toEqual({ team: "FRX" });
    expect(sent[2]?.variables.team).toBe("uuid-frx");
    expect(sent[2]?.variables.state).toBe("frx-back");
  });
});
