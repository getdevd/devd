import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cardCommand } from "../../../src/cli/card.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { listBacklog, listCards, openConnection } from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Ready", in_progress: "Ready", in_review: "Ready", done: "Ready" },
};

function setup(extra: Record<string, unknown> = {}) {
  const fake = new FakeTracker([
    { id: "s-ready", name: "Ready" },
    { id: "s-backlog", name: "Backlog" },
  ]);
  const config: Config = {
    connections: { c: connection },
    projects: { p: { repo: "r", connection: "c", ...extra } },
  };
  const open = openConnection(config, "p", { K: "key" }, fakeFactory({ c: fake }).factory);
  if (!open.ok) throw new Error(open.error.kind);
  return { fake, open: open.value };
}

async function withStore<T>(run: (cache: { store: Store; clock: FakeClock }) => Promise<T>) {
  const clock = new FakeClock();
  const store = Store.open(join(tempDir(), "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  try {
    return await run({ store: store.value, clock });
  } finally {
    store.value.close();
  }
}

const at = (project: string, m: string, n: number) => ({
  project,
  projectId: `id-${project}`,
  milestone: m,
  milestoneOrder: n,
});

const PROJECTS: [string, number][] = [
  ["Apollo", 1],
  ["Hermes", 2],
];

const asked: string[] = [];

function stub(fake: FakeTracker, byProject: Record<string, string[]>) {
  asked.length = 0;
  fake.openMilestones = async (projectId: string) => {
    asked.push(projectId);
    return ok(
      (byProject[projectId] ?? []).map((name, i) => ({ id: name, name, sortOrder: i + 3 })),
    );
  };
}

function filled() {
  const t = setup();
  const m3 = at("Apollo", "M3", 3);
  t.fake.put("A-1", "Backlog", "t", "", { ...m3, kind: "feature", createdAt: 300 });
  t.fake.put("A-2", "Backlog", "t", "", { ...at("Apollo", "M4", 4), priority: 2, createdAt: 100 });
  t.fake.put("A-3", "Backlog", "t", "", { ...m3, kind: "bug", createdAt: 400 });
  t.fake.put("A-4", "Backlog", "t", "", {
    ...m3,
    kind: "feature",
    createdAt: 200,
    blockedBy: [{ id: LinearId.parse("A-50"), done: false }],
  });
  stub(t.fake, { "id-Apollo": ["M3", "M4"] });
  return t;
}

const ids = (res: Awaited<ReturnType<typeof listBacklog>>) =>
  res.ok ? res.value.map((c) => String(c.id)) : res.error.kind;

describe("listBacklog order", () => {
  test("rolls back the cached list if saving a card fails", async () => {
    const { open } = filled();
    await withStore(async (cache) => {
      const save = cache.store.upsertTrackerCard.bind(cache.store);
      let writes = 0;
      cache.store.upsertTrackerCard = (card) => {
        if (++writes === 2) throw new Error("cache write failed");
        save(card);
      };
      await expect(listBacklog(cache, open)).rejects.toThrow("cache write failed");
      expect(cache.store.listTrackerCards()).toEqual([]);
    });
  });

  test("lists the backlog in card order, and drops no card", async () => {
    const { open } = filled();
    const res = await withStore((c) => listBacklog(c, open));
    expect(ids(res)).toEqual(["A-3", "A-4", "A-1", "A-2"]);
  });

  test("asks openMilestones once per distinct project id", async () => {
    const { fake, open } = filled();
    fake.put("A-9", "Backlog", "t", "", at("Hermes", "M1", 1));
    await withStore((c) => listBacklog(c, open));
    expect([...asked].sort()).toEqual(["id-Apollo", "id-Hermes"]);
  });

  test("a milestone-scoped list preserves its order without fetching unrelated milestones", async () => {
    const { fake, open } = filled();
    fake.put("A-9", "Backlog", "t", "", at("Hermes", "M1", 1));
    const all = await withStore((c) => listBacklog(c, open));
    asked.length = 0;
    const scoped = await withStore((c) =>
      listBacklog(c, open, { project: "Apollo", milestone: "M3" }),
    );
    const allIds = ids(all);
    if (typeof allIds === "string") throw new Error(allIds);
    expect(ids(scoped)).toEqual(allIds.filter((id) => ["A-1", "A-3", "A-4"].includes(id)));
    expect(asked).toEqual([]);
  });

  test("returns the tracker error when openMilestones fails", async () => {
    const { fake, open } = filled();
    fake.openMilestones = async () => err({ kind: "request-failed", detail: "boom" });
    const res = await withStore((c) => listBacklog(c, open));
    expect(res).toEqual(
      err({ kind: "tracker", connection: "c", error: { kind: "request-failed", detail: "boom" } }),
    );
  });
});

describe("the current_milestone override", () => {
  function overridden() {
    const t = setup({ tracker_project: "Apollo", card_project: "Hermes", current_milestone: "M4" });
    for (const [name, n] of PROJECTS) {
      t.fake.put(`A-${n}3`, "Backlog", "t", "", { ...at(name, "M3", 3), createdAt: 100 });
      t.fake.put(`A-${n}4`, "Backlog", "t", "", { ...at(name, "M4", 4), createdAt: 200 });
      t.fake.put(`A-${n}5`, "Ready", "t", "", { ...at(name, "M3", 3), createdAt: 100 });
      t.fake.put(`A-${n}6`, "Ready", "t", "", { ...at(name, "M4", 4), createdAt: 200 });
    }
    stub(t.fake, { "id-Apollo": ["M3", "M4"], "id-Hermes": ["M3", "M4"] });
    return t;
  }

  test("listBacklog lists only the M4 cards of both tracker projects", async () => {
    const { open } = overridden();
    const res = await withStore((c) => listBacklog(c, open));
    const all = ids(res);
    if (typeof all === "string") throw new Error(all);
    expect(all.filter((id) => id.startsWith("A-1"))).toEqual(["A-14"]);
    expect(all.filter((id) => id.startsWith("A-2"))).toEqual(["A-24"]);
  });

  test("listCards --ready lists only the Apollo M4 card", async () => {
    const { open } = overridden();
    const res = await withStore((c) => listCards(c, open, true));
    const all = res.ok ? res.value.map((c) => String(c.id)) : [];
    expect(all.filter((id) => id.startsWith("A-1"))).toEqual(["A-16"]);
  });
});

describe("the texts of the backlog order", () => {
  test("the TL reference takes the cards in print order", () => {
    const text = readFileSync(join(import.meta.dir, "../../../roles/tl-reference.md"), "utf8");
    expect(text).toContain("groom the first Backlog card in print order");
    expect(text).toContain("`devd card list --backlog --project <p>`");
    expect(text).not.toContain("Pick the most important cards");
  });
});

describe("the usage text of devd card", () => {
  test("names card order for --backlog", async () => {
    const never = (what: string) => () => {
      throw new Error(`the usage text never reaches ${what}`);
    };
    const shown: string[] = [];
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: tempDir() },
      cwd: "/nonexistent",
      out: (t) => shown.push(t),
      err: (t) => shown.push(t),
      which: () => null,
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("a runner"),
      git: gitRunner,
      codeHost: never("a code host"),
      readStdin: async () => "",
    };
    expect(await cardCommand([], deps)).toBe(2);
    const text = shown.join("");
    expect(text).toContain("--backlog: the backlog cards in card order");
    expect(text).not.toContain("in the tracker's order");
  });
});
