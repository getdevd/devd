/** A project's `owns` is the scope of what devd acts on in a tracker project that other projects share. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import * as configModule from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { listCards, openConnection, readOpenCards } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { strictScope } from "../../helpers/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: configModule.LinearConnection = {
  kind: "linear",
  workspace: "w",
  team: "FRX",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};

function parse(projects: Record<string, unknown>) {
  return configModule.Config.safeParse({ connections: { c: connection }, projects });
}
const proj = (extra: Record<string, unknown> = {}) => ({
  repo: "/r/o/r",
  connection: "c",
  tracker_project: "shared",
  teams: ["FRX", "AGX"],
  ...extra,
});

function fake(): FakeTracker {
  const f = new FakeTracker([
    { id: "s-back", name: "Backlog", type: "backlog" },
    { id: "s-todo", name: "Todo", type: "unstarted" },
    { id: "s-prog", name: "In Progress", type: "started" },
    { id: "s-rev", name: "In Review", type: "started" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  f.put("FRX-1", "Todo", "a", "", {
    rank: 3,
    labels: ["alpha"],
    project: "shared",
    projectId: "shared",
  });
  f.put("FRX-2", "Todo", "b", "", {
    rank: 2,
    labels: ["image"],
    project: "shared",
    projectId: "shared",
  });
  f.put("AGX-1", "Todo", "c", "", {
    rank: 1,
    labels: ["Image"],
    project: "shared",
    projectId: "shared",
  });
  f.put("AGX-2", "Todo", "d", "", {
    rank: 4,
    labels: ["alpha"],
    project: "shared",
    projectId: "shared",
  });
  f.put("AGX-3", "Backlog", "e", "", { labels: ["image"], project: "shared", projectId: "shared" });
  return f;
}

async function read(config: configModule.Config, name: string) {
  const open = openConnection(config, name, { K: "key" }, fakeFactory({ c: fake() }).factory);
  if (!open.ok) throw new Error(open.error.kind);
  const store = Store.open(join(tempDir(), "devd.db"), new FakeClock());
  if (!store.ok) throw new Error(store.error.kind);
  store.value.useScope(config);
  strictScope(store.value);
  try {
    const cache = { store: store.value, clock: new FakeClock() };
    const all = await listCards(cache, open.value, false);
    const ready = await listCards(cache, open.value, true);
    const cards = await readOpenCards(cache, open.value);
    if (!all.ok || !ready.ok || !cards.ok) throw new Error("read failed");
    const next = await cards.value.ready();
    if (!next.ok) throw new Error("ready failed");
    return {
      list: all.value.map((c) => String(c.id)).sort(),
      ready: ready.value.map((c) => String(c.id)),
      next: next.value[0] === undefined ? undefined : String(next.value[0].id),
    };
  } finally {
    store.value.close();
  }
}

describe("owns config", () => {
  test("parses with a label or teams, and without the key", () => {
    expect(parse({ p: proj({ owns: { label: "alpha" } }) }).success).toBe(true);
    expect(parse({ p: proj({ owns: { teams: ["FRX"] } }) }).success).toBe(true);
    expect(parse({ p: proj() }).success).toBe(true);
  });
  test("an empty filter fails and names the key", () => {
    for (const owns of [{}, { label: "" }, { teams: [] }, { projects: [] }, { nope: "x" }]) {
      const res = parse({ p: proj({ owns }) });
      expect(res.success).toBe(false);
      expect(JSON.stringify(res.error?.issues)).toContain("owns");
    }
  });
});

describe("owns selection", () => {
  // Each project is loaded alone: a pair on one scope needs disjoint owns.teams.
  const config = (name: string): configModule.Config => {
    const own: Record<string, unknown> = {
      byLabel: proj({ owns: { label: "image" } }),
      byTeam: proj({ owns: { teams: ["FRX"] } }),
      plain: proj(),
    };
    const parsed = parse({ [name]: own[name] });
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("bad config");
    return parsed.data;
  };
  test("a label filter keeps the cards with the label", async () => {
    const got = await read(config("byLabel"), "byLabel");
    expect(got.list).toEqual(["AGX-1", "FRX-2"]);
    expect(got.ready).toEqual(["AGX-1", "FRX-2"]);
    expect(got.next).toBe("AGX-1");
  });
  test("a team filter keeps the cards of the teams", async () => {
    const got = await read(config("byTeam"), "byTeam");
    expect(got.list).toEqual(["FRX-1", "FRX-2"]);
    expect(got.ready).toEqual(["FRX-1", "FRX-2"]);
    expect(got.next).toBe("FRX-1");
  });
  test("a project with no owns acts on no card", async () => {
    const got = await read(config("plain"), "plain");
    expect(got.list).toEqual([]);
    expect(got.ready).toEqual([]);
    expect(got.next).toBeUndefined();
  });
});

describe("overlap refusal", () => {
  test("two unfiltered projects on the same tracker project and teams are refused, naming both", () => {
    const parsed = parse({ alpha: proj(), image: proj(), other: proj({ tracker_project: "x" }) });
    expect(parsed.success).toBe(false);
    const text = JSON.stringify(parsed.error?.issues);
    expect(text).toContain("alpha");
    expect(text).toContain("image");
  });
  test("disjoint owns.teams on both projects loads", () => {
    const parsed = parse({
      a: proj({ owns: { teams: ["FRX"] } }),
      b: proj({ owns: { teams: ["AGX"] } }),
    });
    expect(parsed.success).toBe(true);
  });
  test("a filter on one project only is refused", () => {
    expect(parse({ a: proj(), b: proj({ owns: { teams: ["AGX"] } }) }).success).toBe(false);
  });
});

describe("overlap refusal by workspace", () => {
  test("two connection names on one workspace are still refused", () => {
    const parsed = configModule.Config.safeParse({
      connections: { c: connection, d: connection },
      projects: { a: proj(), b: { ...proj(), connection: "d" } },
    });
    expect(parsed.success).toBe(false);
  });
});
