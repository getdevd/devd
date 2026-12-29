import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { LinearConnection, Owns } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { createCard } from "../../../src/trackers/cards.ts";
import { FileTracker } from "../../../src/trackers/file.ts";
import { createLinearTracker, type Send } from "../../../src/trackers/linear.ts";
import {
  PROJECT_WRITE_METHODS,
  READ_METHODS,
  refusalLogOf,
  scopeTracker,
  WRITE_METHODS,
} from "../../../src/trackers/scope.ts";
import type { Tracker } from "../../../src/trackers/tracker.ts";
import { FakeTracker } from "../../helpers/fake-tracker.ts";
import { strictScope } from "../../helpers/scope.ts";
import { tempDir } from "../../helpers/tmp.ts";

const id = (v: string) => LinearId.parse(v);
const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world(owns: Owns | undefined) {
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  const tracker = scopeTracker(fake, {
    owns,
    log: refusalLogOf(store),
    team: () => "AGX",
  });
  const refused = () => store.eventsOfKind("tracker.write-refused").map((e) => e.data);
  const writes = () =>
    fake.calls.filter((c) => !["card", "states", "projects", "milestones"].includes(c.op));
  return { store, fake, tracker, refused, writes };
}

describe("a moved item", () => {
  test("the check reads the item now, so a move in the tracker changes the answer at once", async () => {
    const w = world({ projects: ["demo 1.5"] });
    w.fake.put("MOX-1", "Todo", "t", "", { project: "demo 1.5", projectId: "p-1" });
    expect((await w.tracker.comment(id("MOX-1"), "one")).ok).toBe(true);
    // Someone moves the item in the tracker; no devd command runs.
    w.fake.put("MOX-1", "Todo", "t", "", { project: "other", projectId: "p-2" });
    const refused = await w.tracker.comment(id("MOX-1"), "two");
    expect(!refused.ok && refused.error.kind).toBe("out-of-scope");
    expect(w.fake.calls.filter((c) => c.op === "comment")).toHaveLength(1);
    expect(w.refused()).toEqual([{ card: "MOX-1", action: "comment" }]);
    // A read of the item that still shows the old project does not allow the write.
    await w.tracker.card(id("MOX-1"));
    const again = await w.tracker.comment(id("MOX-1"), "three");
    expect(!again.ok && again.error.kind).toBe("out-of-scope");
    expect(w.fake.calls.filter((c) => c.op === "comment")).toHaveLength(1);
    // A second refused comment adds no event.
    expect(w.refused()).toHaveLength(1);
    // The item moves back, and the next comment goes through.
    w.fake.put("MOX-1", "Todo", "t", "", { project: "demo 1.5", projectId: "p-1" });
    expect((await w.tracker.comment(id("MOX-1"), "four")).ok).toBe(true);
    expect(w.fake.calls.filter((c) => c.op === "comment")).toHaveLength(2);
  });

  test("an item outside every scope can be read", async () => {
    const w = world({ teams: ["AGX"] });
    w.fake.put("MOX-9", "Todo");
    expect((await w.tracker.card(id("MOX-9"))).ok).toBe(true);
  });

  test("owns unset refuses every write", async () => {
    const w = world(undefined);
    w.fake.put("AGX-1", "Todo");
    const res = await w.tracker.setState(id("AGX-1"), "s-done");
    expect(!res.ok && res.error.kind).toBe("out-of-scope");
    expect(w.writes()).toEqual([]);
  });
});

describe("creation", () => {
  const input = { title: "t", description: "d", project: "demo 1.5" };
  test("a card in the scope is created with one request", async () => {
    const w = world({ teams: ["AGX"] });
    const res = await w.tracker.createCard({ ...input, team: "AGX" });
    expect(res.ok).toBe(true);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(1);
  });
  test("a card outside the scope is refused before any request, naming the settings", async () => {
    const w = world({ teams: ["MOX"] });
    const res = await w.tracker.createCard({ ...input, team: "AGX" });
    expect(!res.ok && res.error.kind).toBe("out-of-scope");
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toEqual([]);
    const text = JSON.stringify(res);
    for (const name of ["card_team", "card_project", "owns"]) expect(text).toContain(name);
  });
  test("with no team given the team of the connection is used", async () => {
    const w = world({ teams: ["AGX"] });
    expect((await w.tracker.createCard(input)).ok).toBe(true);
    const other = world({ teams: ["MOX"] });
    expect((await other.tracker.createCard(input)).ok).toBe(false);
  });
  test("a milestone set at creation is tested too", async () => {
    const w = world({ milestones: ["M6.5"] });
    const plain = await w.tracker.createCard({ ...input, team: "AGX" });
    expect(plain.ok).toBe(false);
    const withMilestone = await w.tracker.createCard({ ...input, team: "AGX", milestone: "M6.5" });
    expect(withMilestone.ok).toBe(true);
  });
  test("the card layer refuses before any request too", async () => {
    const w = world({ teams: ["MOX"] });
    const open = {
      name: "c",
      connection: {
        kind: "linear",
        workspace: "w",
        team: "AGX",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "P", in_review: "R", done: "Done" },
      },
      owns: { teams: ["MOX"] },
      tracker: w.fake,
      redact: (t: string) => t,
    } satisfies Parameters<typeof createCard>[1];
    w.store.useScope({ projects: { p: { connection: "c", owns: { teams: ["MOX"] } } } });
    strictScope(w.store);
    const res = await createCard({ store: w.store, clock: new FakeClock() }, open, input);
    expect(res.ok).toBe(false);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toEqual([]);
  });
});

/** A Linear send that answers the read of the item and records every other request. */
function linear(project: string, firstLabels?: string[]) {
  const sent: string[] = [];
  const send: Send = async (query) => {
    const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    sent.push(name);
    if (name === "DevdLabels")
      return {
        issue: {
          labels: { nodes: [{ name: "Agent" }], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      };
    if (name === "DevdCard")
      return {
        issue: {
          identifier: "MOX-5",
          title: "t",
          url: "u",
          sortOrder: 1,
          priority: 0,
          state: { id: "s", name: "Todo" },
          project: { id: "p", name: project },
          projectMilestone: { id: "m-1", name: "M6.5", sortOrder: 1 },
          ...(firstLabels === undefined
            ? {}
            : {
                labels: {
                  nodes: firstLabels.map((name) => ({ name })),
                  pageInfo: { hasNextPage: true, endCursor: "c1" },
                },
              }),
          inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
          description: "",
          comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      };
    return {};
  };
  const connection: LinearConnection = {
    kind: "linear",
    workspace: "w",
    team: "MOX",
    api_key_env: "K",
    states: { ready: "Todo", in_progress: "P", in_review: "R", done: "Done" },
  };
  return { sent, send, connection };
}

const Outcome = z.object({ ok: z.boolean(), error: z.object({ kind: z.string() }).optional() });
type Call = (t: Tracker) => Promise<unknown>;
const WRITES: Record<string, { action: string; call: Call }> = {
  setState: { action: "move", call: (t) => t.setState(id("MOX-5"), "s") },
  comment: { action: "comment", call: (t) => t.comment(id("MOX-5"), "b") },
  updateCard: { action: "update", call: (t) => t.updateCard(id("MOX-5"), { description: "d" }) },
  setPriority: { action: "priority", call: (t) => t.setPriority(id("MOX-5"), "high") },
  setMilestone: { action: "milestone", call: (t) => t.setMilestone(id("MOX-5"), "M1") },
  addBlocks: { action: "relation", call: (t) => t.addBlocks(id("MOX-5"), id("MOX-6")) },
  removeBlocks: { action: "relation", call: (t) => t.removeBlocks(id("MOX-5"), id("MOX-6")) },
};

describe("every write goes through the check", () => {
  test("each method of the Tracker interface is in the read set or the write set", () => {
    const sets = new Set<string>([...READ_METHODS, ...WRITE_METHODS, ...PROJECT_WRITE_METHODS]);
    const path = join(tempDir(), "t.json");
    writeFileSync(path, JSON.stringify({ states: [{ id: "s", name: "Todo" }] }));
    const adapters: object[] = [
      createLinearTracker(linear("p").connection, linear("p").send),
      new FileTracker(path, new FakeClock()),
    ];
    for (const adapter of adapters) {
      const names = new Set<string>();
      for (
        let o = Object.getPrototypeOf(adapter);
        o !== Object.prototype;
        o = Object.getPrototypeOf(o)
      )
        for (const n of Object.getOwnPropertyNames(o)) if (n !== "constructor") names.add(n);
      const loose = [...names].filter((n) => !sets.has(n) && !n.startsWith("#"));
      // Protected helpers of the in-memory base are not Tracker methods.
      expect(
        loose.filter((n) => typeof Reflect.get(adapter, n) === "function" && !isHelper(n)),
      ).toEqual([]);
    }
  });

  for (const [method, { action, call }] of Object.entries(WRITES)) {
    test(`the Linear adapter refuses ${method} for an item outside the scope, with no request`, async () => {
      const l = linear("human plan");
      const store = Store.open(join(tempDir(), "devd.db"), new FakeClock());
      if (!store.ok) throw new Error(store.error.kind);
      const tracker = scopeTracker(createLinearTracker(l.connection, l.send), {
        owns: { projects: ["demo 1.5"] },
        log: refusalLogOf(store.value),
        team: () => "MOX",
      });
      const res = Outcome.parse(await call(tracker));
      expect(res.ok).toBe(false);
      expect(res.error?.kind).toBe("out-of-scope");
      expect(l.sent.filter((n) => n !== "DevdCard")).toEqual([]);
      expect(store.value.eventsOfKind("tracker.write-refused").map((e) => e.data.action)).toEqual([
        action,
      ]);
    });

    test(`the file adapter refuses ${method} for an item outside the scope, with no change`, async () => {
      const path = join(tempDir(), "t.json");
      const doc = {
        id_prefix: "MOX",
        next_number: 7,
        states: [
          { id: "s", name: "Todo", type: "unstarted" },
          { id: "d", name: "Done", type: "completed" },
        ],
        projects: [{ id: "p", name: "human plan" }],
        milestones: { p: [{ id: "m", name: "M1", sortOrder: 1 }] },
        cards: [
          { id: "MOX-5", title: "t", state: "Todo", project: "p" },
          { id: "MOX-6", title: "u", state: "Todo", project: "p" },
        ],
      };
      writeFileSync(path, JSON.stringify(doc));
      const store = Store.open(join(tempDir(), "devd.db"), new FakeClock());
      if (!store.ok) throw new Error(store.error.kind);
      const tracker = scopeTracker(new FileTracker(path, new FakeClock()), {
        owns: { projects: ["demo 1.5"] },
        log: refusalLogOf(store.value),
        team: () => "MOX",
      });
      const before = await Bun.file(path).text();
      const res = Outcome.parse(await call(tracker));
      expect(res.error?.kind).toBe("out-of-scope");
      expect(await Bun.file(path).text()).toBe(before);
      expect(store.value.eventsOfKind("tracker.write-refused").map((e) => e.data.action)).toEqual([
        action,
      ]);
    });
  }
});

/** The names that the in-memory base keeps for its own use. */
function isHelper(name: string): boolean {
  return [
    "store",
    "view",
    "urlFor",
    "milestoneNamesOf",
    "moveToState",
    "touch",
    "put",
    "blockedEntry",
    "projectForCreate",
  ].includes(name);
}

describe("what the tracker says about the item", () => {
  const guarded = (l: ReturnType<typeof linear>, owns: Owns) => {
    const store = Store.open(join(tempDir(), "devd.db"), new FakeClock());
    if (!store.ok) throw new Error(store.error.kind);
    return scopeTracker(createLinearTracker(l.connection, l.send), {
      owns,
      log: refusalLogOf(store.value),
      team: () => "MOX",
    });
  };
  test("a label beyond the first page of labels counts", async () => {
    const l = linear("human plan", ["a", "b"]);
    const res = Outcome.parse(await guarded(l, { label: "agent" }).comment(id("MOX-5"), "b"));
    expect(res.error?.kind).not.toBe("out-of-scope");
    expect(l.sent).toContain("DevdLabels");
  });
  test("a milestone entry that is an id matches the milestone of the item", async () => {
    const l = linear("human plan");
    const res = Outcome.parse(await guarded(l, { milestones: ["m-1"] }).comment(id("MOX-5"), "b"));
    expect(res.error?.kind).not.toBe("out-of-scope");
  });
});
