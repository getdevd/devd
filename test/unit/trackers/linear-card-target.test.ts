/** Writes and done checks for a project that lists several Linear teams. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectOfCardPrefix } from "../../../src/cli/review.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type Connection, teamsOf } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { findPrivateReference } from "../../../src/ship/private-refs.ts";
import {
  inOpenProject,
  moveCard,
  type OpenConnection,
  selectConnection,
} from "../../../src/trackers/cards.ts";
import { createLinearTracker } from "../../../src/trackers/linear.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const base: Connection = {
  kind: "linear",
  workspace: "w",
  team: "FRX",
  api_key_env: "K",
  states,
};
const multi: Connection = { ...base, teams: ["FRX", "AGX"] };

type St = { id: string; name: string; type: string };
const named = (p: string): St[] => [
  { id: `${p}-back`, name: "Backlog", type: "backlog" },
  { id: `${p}-todo`, name: "Todo", type: "unstarted" },
  { id: `${p}-prog`, name: "In Progress", type: "started" },
  { id: `${p}-done`, name: "Done", type: "completed" },
];
const TEAMS: Record<string, St[]> = { FRX: named("frx"), AGX: named("agx") };
const stateOf = (id: string): St => {
  const found = Object.values(TEAMS)
    .flat()
    .find((s) => s.id === id);
  if (found === undefined) throw new Error(`no state ${id}`);
  return found;
};

type Vars = Record<string, unknown>;
type Row = { id: string; state: string };

/** A fake Linear that answers by operation name and records each request. */
function server(rows: Row[], redirects: Record<string, string> = {}) {
  const sent: { op: string; variables: Vars }[] = [];
  const row = (id: unknown) => rows.find((r) => r.id === (redirects[String(id)] ?? id));
  const issue = (r: Row) => ({
    identifier: r.id,
    title: r.id,
    url: "u",
    sortOrder: 1,
    priority: 0,
    state: stateOf(r.state),
    inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
  });
  const handlers: Record<string, (v: Vars) => unknown> = {
    DevdStates: (v) => ({ teams: { nodes: [{ states: { nodes: TEAMS[String(v.team)] } }] } }),
    DevdCard: (v) => {
      const r = row(v.id);
      const comments = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      return { issue: r === undefined ? null : { ...issue(r), description: "", comments } };
    },
    DevdMove: (v) => {
      const r = row(v.id);
      if (r === undefined) throw new Error("Entity not found");
      r.state = String(v.state);
      return { issueUpdate: { success: true, issue: issue(r) } };
    },
    // As Linear does: a card that does not exist fails the whole request.
    DevdDoneAmong: (v) =>
      Object.fromEntries(
        Object.keys(v).map((k, i) => {
          const r = row(v[k]);
          if (r === undefined) throw new Error("Entity not found");
          return [`c${i}`, { identifier: r.id, state: stateOf(r.state) }];
        }),
      ),
  };
  const send = async (query: string, variables: Vars): Promise<unknown> => {
    const op = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    sent.push({ op, variables });
    const handler = handlers[op];
    if (handler === undefined) throw new Error(`unexpected request ${op}`);
    return handler(variables);
  };
  return { send, sent };
}

describe("a move sends the state id of the card's own team", () => {
  const open = (srv: ReturnType<typeof server>): OpenConnection => ({
    name: "c",
    connection: multi,
    tracker: createLinearTracker(multi, srv.send),
    redact: (t) => t,
  });
  const clock = new FakeClock(1_800_000_000_000);
  const move = async (rows: Row[], id: string, redirects: Record<string, string> = {}) => {
    const srv = server(rows, redirects);
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const res = await moveCard(
      { store: opened.value, clock },
      open(srv),
      LinearId.parse(id),
      "in_progress",
    );
    opened.value.close();
    expect(res.ok).toBe(true);
    return srv.sent.filter((s) => s.op === "DevdMove").map((s) => s.variables.state);
  };

  test("AGX-2 gets AGX's id, FRX-2148 reported in AGX gets AGX's id, a FRX card gets FRX's", async () => {
    const rows = [
      { id: "AGX-2", state: "agx-todo" },
      { id: "FRX-2070", state: "frx-todo" },
    ];
    expect(await move(rows, "AGX-2")).toEqual(["agx-prog"]);
    expect(await move(rows, "FRX-2148", { "FRX-2148": "AGX-2" })).toEqual(["agx-prog"]);
    expect(await move(rows, "FRX-2070")).toEqual(["frx-prog"]);
  });
});

describe("doneAmong with several teams", () => {
  test("a card in its own team's Done state is returned, with no done id given", async () => {
    const srv = server([
      { id: "FRX-2070", state: "frx-done" },
      { id: "AGX-2", state: "agx-done" },
      { id: "AGX-3", state: "agx-prog" },
    ]);
    const tracker = createLinearTracker(multi, srv.send);
    const ids = ["FRX-2070", "AGX-2", "AGX-3"].map((id) => LinearId.parse(id));
    const res = await tracker.doneAmong?.(ids);
    expect(res?.ok && res.value).toEqual(["FRX-2070", "AGX-2"].map((id) => LinearId.parse(id)));
  });

  test("a card that does not exist is left out and the others are still returned", async () => {
    const srv = server([
      { id: "AGX-2", state: "agx-done" },
      { id: "FRX-5", state: "frx-done" },
    ]);
    const ids = ["AGX-2", "AGX-404", "FRX-5"].map((id) => LinearId.parse(id));
    const res = await createLinearTracker(multi, srv.send).doneAmong?.(ids);
    expect(res?.ok && res.value).toEqual(["AGX-2", "FRX-5"].map((id) => LinearId.parse(id)));
  });

  test("a FRX id that Linear answers with the AGX card in Done is returned as asked", async () => {
    const srv = server([{ id: "AGX-2", state: "agx-done" }], { "FRX-2148": "AGX-2" });
    const res = await createLinearTracker(multi, srv.send).doneAmong?.([
      LinearId.parse("FRX-2148"),
    ]);
    expect(res?.ok && res.value).toEqual([LinearId.parse("FRX-2148")]);
  });
});

describe("createCard in the card team under a parent", () => {
  test("sends AGX's team id, the project's id and the parent", async () => {
    const sent: { query: string; variables: Vars }[] = [];
    const answers: unknown[] = [
      { teams: { nodes: [{ id: "uuid-agx", states: { nodes: TEAMS.AGX } }] } },
      {
        projects: {
          nodes: [
            {
              id: "proj-1",
              name: "P",
              projectMilestones: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          ],
        },
      },
      {
        issueCreate: {
          success: true,
          issue: {
            identifier: "AGX-9",
            title: "T",
            url: "u",
            sortOrder: 1,
            priority: 0,
            state: TEAMS.AGX?.[0],
            inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        },
      },
    ];
    const send = async (query: string, variables: Vars) => {
      sent.push({ query, variables });
      return answers[sent.length - 1];
    };
    const res = await createLinearTracker(multi, send).createCard({
      title: "T",
      description: "D",
      project: "P",
      team: "AGX",
      parent: "FRX-1931",
    });
    expect(res.ok && String(res.value.id)).toBe("AGX-9");
    expect(sent[0]?.variables).toEqual({ team: "AGX" });
    expect(sent[1]?.variables.team).toBe("AGX");
    expect(sent[2]?.variables).toMatchObject({
      team: "uuid-agx",
      state: "agx-back",
      project: "proj-1",
      parentId: "FRX-1931",
    });
    expect(sent[2]?.query).toContain("parentId: $parentId");
  });

  test("a team the project does not list sends no request", async () => {
    let calls = 0;
    const send = async () => {
      calls++;
      return {};
    };
    const res = await createLinearTracker(multi, send).createCard({
      title: "T",
      description: "D",
      project: "P",
      team: "XYZ",
    });
    expect(res.ok).toBe(false);
    expect(calls).toBe(0);
  });
});

describe("config: card settings", () => {
  const conn = (kind: "linear" | "file") =>
    kind === "linear" ? base : { kind: "file", file: join(tempDir(), "f.json"), states };
  const parse = (project: Record<string, unknown>, kind: "linear" | "file" = "linear") => {
    const connection = conn(kind);
    if (connection.kind === "file") writeFileSync(connection.file, "{}");
    return Config.safeParse({
      connections: { c: connection },
      projects: { p: { repo: "/r", connection: "c", ...project } },
    });
  };

  test("a full set parses", () => {
    expect(
      parse({
        teams: ["FRX", "AGX"],
        card_team: "AGX",
        card_project: "Agent work",
        card_parent_required: true,
        card_parent_default: "FRX-1931",
      }).success,
    ).toBe(true);
  });

  test("a card_team that is not listed fails, naming the listed teams", () => {
    const res = parse({ teams: ["FRX", "AGX"], card_team: "XYZ" });
    expect(res.success).toBe(false);
    expect(JSON.stringify(res.error?.issues)).toContain("the listed teams are: FRX, AGX");
  });

  test("without teams, the card team is the connection's team", () => {
    expect(parse({ card_team: "FRX" }).success).toBe(true);
    expect(parse({ card_team: "AGX" }).success).toBe(false);
  });

  test.each([
    ["card_team", "AGX"],
    ["card_project", "P"],
    ["card_parent_required", true],
    ["card_parent_default", "FRX-1"],
  ])("%s on a file connection fails", (key, value) => {
    expect(parse({ [key]: value }, "file").success).toBe(false);
  });

  test("a config without the keys parses as before", () => {
    expect(parse({}).success).toBe(true);
  });
});

describe("a card id of any listed team maps to the project", () => {
  const two = (a: string[], b: string[]) =>
    Config.parse({
      connections: {
        one: { ...base, workspace: "w1" },
        two: { ...base, workspace: "w2", team: b[0] ?? "X" },
      },
      projects: {
        a: { repo: "/a", connection: "one", teams: a },
        b: { repo: "/b", connection: "two", teams: b },
      },
    });

  test("AGX-7 maps to the project that lists AGX; AGX-2 maps to none when two projects list it", () => {
    const one = Config.parse({
      connections: { one: base },
      projects: { a: { repo: "/a", connection: "one", teams: ["FRX", "AGX"] } },
    });
    expect(projectOfCardPrefix(one, "AGX-7")).toBe("a");
    expect(projectOfCardPrefix(one, "FRX-1")).toBe("a");
    const both = two(["FRX", "AGX"], ["XYZ", "AGX"]);
    expect(projectOfCardPrefix(both, "AGX-2")).toBeUndefined();
    expect(projectOfCardPrefix(both, "XYZ-1")).toBe("b");
  });

  test("the scan of each project flags only its own connection's teams", () => {
    const both = two(["FRX", "AGX"], ["XYZ", "AGX"]);
    const scan = (project: string, text: string) => {
      const selected = selectConnection(both, project);
      if (!selected.ok) throw new Error("no connection");
      return findPrivateReference([{ name: "commit message", text }], {
        teams: teamsOf(selected.value.connection),
      });
    };
    expect(scan("a", "Fix AGX-7")).not.toBeNull();
    expect(scan("a", "Fix FRX-7")).not.toBeNull();
    expect(scan("a", "Fix XYZ-7")).toBeNull();
    expect(scan("b", "Fix XYZ-7")).not.toBeNull();
    expect(scan("b", "Fix FRX-7")).toBeNull();
  });
});

describe("reads keep a card of the card project", () => {
  const open = { project: "Plan", cardTarget: { project: "Agent work" } };
  test("a card of tracker_project or card_project is kept; another is not", () => {
    expect(inOpenProject(open, "Plan")).toBe(true);
    expect(inOpenProject(open, "Agent work")).toBe(true);
    expect(inOpenProject(open, "Other")).toBe(false);
    expect(inOpenProject(open, null)).toBe(false);
    expect(inOpenProject({ project: "Plan" }, "Agent work")).toBe(false);
  });
});

describe("devd config set card keys", () => {
  test("each key is stored", async () => {
    const home = homeWith({
      connections: { c: base },
      projects: { devd: { repo: tempDir(), connection: "c" } },
    });
    const set = (key: string, value: string) =>
      run(["config", "set", "--project", "devd", key, value], {
        home,
        clock: new FakeClock(1),
        env: { DEVD_ROLE: "em" },
      });
    const file = () => Bun.file(join(home, ".devd", "config.json")).text();
    const first = await set("card_project", "Agent work");
    expect(first.code).toBe(0);
    expect((await set("card_parent_required", "true")).code).toBe(0);
    expect((await set("card_parent_default", "FRX-1931")).code).toBe(0);
    const stored = JSON.parse(await file()).projects.devd;
    expect(stored).toMatchObject({
      card_project: "Agent work",
      card_parent_required: true,
      card_parent_default: "FRX-1931",
    });
  });
});
