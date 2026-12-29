/** New cards go to the project's card team and card project, under a parent. */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { fileOnce } from "../../../src/poll/gate-drift.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { createCalls, setup } from "../../helpers/followup-file.ts";

type T = ReturnType<typeof setup>;

/** The shared setup, where project p1 lists teams A and B and files new cards in team B. */
function target(card: Record<string, unknown>) {
  const t = setup();
  const path = join(t.home, ".devd", "config.json");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.projects.p1 = { ...config.projects.p1, teams: ["A", "B"], card_team: "B", ...card };
  writeFileSync(path, JSON.stringify(config));
  writeFileSync(join(t.home, "body.md"), "## Goal\nx");
  return t;
}

const created = (t: T) => t.one.calls.filter((c) => c.op === "createCard");

const create = (t: T, ...extra: string[]) =>
  t.cli([
    "card",
    "create",
    "A title",
    "--project",
    "p1",
    "--body-file",
    join(t.home, "body.md"),
    "--type",
    "bug",
    "--priority",
    "low",
    ...extra,
  ]);

describe("devd card create with card settings", () => {
  test("a required parent with none given and no default refuses, naming the setting", async () => {
    const t = target({ card_project: "cp", card_parent_required: true });
    const res = await create(t);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("card_parent_required");
    expect(createCalls(t.one)).toBe(0);
  });

  test("the default parent, the card team and the card project reach the tracker", async () => {
    const t = target({
      card_project: "cp",
      card_parent_required: true,
      card_parent_default: "A-1",
    });
    const res = await create(t);
    expect(res.code).toBe(0);
    expect(created(t)).toMatchObject([{ project: "cp", team: "B", parent: "A-1" }]);
  });

  test("--parent wins over the default", async () => {
    const t = target({ card_project: "cp", card_parent_default: "A-1" });
    t.one.put("A-5", "Todo");
    const res = await create(t, "--parent", "A-5");
    expect(res.code).toBe(0);
    expect(created(t)).toMatchObject([{ parent: "A-5" }]);
  });

  test("a parent in the card team is refused", async () => {
    const t = target({ card_project: "cp" });
    t.one.put("B-3", "Todo");
    const res = await create(t, "--parent", "B-3");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("must be a card of team A");
    expect(createCalls(t.one)).toBe(0);
  });

  // The tracker answers an old id with the card as it is now, as Linear does for a moved card.
  const moved = (t: T, old: string, now: string) => {
    t.one.put(old, "Todo");
    const read = t.one.card.bind(t.one);
    t.one.card = async (id) => {
      const res = await read(id);
      return res.ok && id === old
        ? { ok: true, value: { ...res.value, id: LinearId.parse(now) } }
        : res;
    };
  };

  test("an old id of a card that now is in the card team is refused", async () => {
    const t = target({ card_project: "cp" });
    moved(t, "A-7", "B-9");
    const res = await create(t, "--parent", "A-7");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("B-9");
    expect(createCalls(t.one)).toBe(0);
  });

  test("an old id of a card that is in the connection team is accepted", async () => {
    const t = target({ card_project: "cp" });
    moved(t, "OLD-7", "A-9");
    const res = await create(t, "--parent", "OLD-7");
    expect(res.code).toBe(0);
    expect(created(t)).toMatchObject([{ parent: "OLD-7" }]);
  });

  test("without card settings the card goes to the connection team with no parent", async () => {
    const t = setup();
    writeFileSync(join(t.home, "body.md"), "## Goal\nx");
    const res = await create(t);
    expect(res.code).toBe(0);
    const [call] = created(t);
    expect(call).toMatchObject({ project: "p1" });
    expect(call).not.toHaveProperty("team");
    expect(call).not.toHaveProperty("parent");
  });
});

describe("devd followup file with card settings", () => {
  test("a required parent with none refuses and files nothing", async () => {
    const t = target({ card_project: "cp", card_parent_required: true });
    t.seed("retry the thing");
    const res = await t.file("1");
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("card_parent_required");
    expect(createCalls(t.one)).toBe(0);
    expect(t.rows()[0]).toMatchObject({ status: "open", filed_card: null });
  });

  test("the default parent files in the card team and the card project", async () => {
    const t = target({ card_project: "cp", card_parent_default: "A-1" });
    t.seed("retry the thing");
    const res = await t.file("1");
    expect(res.code).toBe(0);
    expect(created(t)).toMatchObject([{ project: "cp", team: "B", parent: "A-1" }]);
  });
});

describe("devd improve apply with card settings", () => {
  const add = async (t: T) => {
    const added = await t.cli([
      "improve",
      "add",
      "--title",
      "Shorter prompts",
      "--goal",
      "Cut",
      "--criterion",
      "A is fast",
    ]);
    const id = added.out.trim();
    await t.cli(["improve", "approve", id, "--by", "owner"]);
    return id;
  };

  test("a required parent with none refuses and files nothing", async () => {
    const t = target({ card_project: "cp", card_parent_required: true });
    const res = await t.cli(["improve", "apply", await add(t), "--project", "p1"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("card_parent_required");
    expect(createCalls(t.one)).toBe(0);
  });

  test("--parent files the card under that card", async () => {
    const t = target({ card_project: "cp", card_parent_required: true });
    t.one.put("A-6", "Todo");
    const res = await t.cli([
      "improve",
      "apply",
      await add(t),
      "--project",
      "p1",
      "--parent",
      "A-6",
    ]);
    expect(res.code).toBe(0);
    expect(created(t)).toMatchObject([{ team: "B", parent: "A-6" }]);
  });

  test("the default parent files in the card team and the card project", async () => {
    const t = target({ card_project: "cp", card_parent_default: "A-1" });
    const res = await t.cli(["improve", "apply", await add(t), "--project", "p1"]);
    expect(res.code).toBe(0);
    expect(created(t)).toMatchObject([{ project: "cp", team: "B", parent: "A-1" }]);
  });
});

describe("a check card of the poll with card settings", () => {
  const card = {
    check: "gate check",
    event: "gate.cut-filed",
    card: { title: "Cut", description: "d" },
  };

  function rig(settings: Record<string, unknown>) {
    const t = target(settings);
    // The settings go on after the parse, so the config loads on any base and the poll
    // check fails by its own assertion where the settings are not read.
    const raw = JSON.parse(readFileSync(join(t.home, ".devd", "config.json"), "utf8"));
    const own: Record<string, unknown> = {};
    for (const key of Object.keys(settings)) {
      own[key] = raw.projects.p1[key];
      delete raw.projects.p1[key];
    }
    delete raw.projects.p1.card_team;
    const config = Config.parse(raw);
    const p1 = config.projects?.p1;
    if (p1 === undefined) throw new Error("project p1");
    Object.assign(p1, { card_team: "B", ...own });
    const store = Store.open(join(t.home, ".devd", "devd.db"), t.clock);
    if (!store.ok) throw new Error("store");
    const warned: string[] = [];
    const { factory } = fakeFactory({ one: t.one, two: t.two });
    const deps = {
      store: store.value,
      config,
      env: { K1: "k1", K2: "k2" },
      tracker: factory,
      warn: (line: string) => warned.push(line),
    };
    return { t, deps, warned, close: () => store.value.close() };
  }

  test("a required parent with none warns and files nothing", async () => {
    const r = rig({ card_project: "cp", card_parent_required: true });
    expect(await fileOnce(r.deps, "p1", card)).toBeNull();
    expect(r.warned.join("\n")).toContain("card_parent_required");
    expect(createCalls(r.t.one)).toBe(0);
    r.close();
  });

  test("a default parent files in the card project, and the next check finds that card open", async () => {
    const r = rig({ card_project: "cp", card_parent_default: "A-1" });
    const id = await fileOnce(r.deps, "p1", card);
    expect(id).not.toBeNull();
    expect(created(r.t)).toMatchObject([{ project: "cp", team: "B", parent: "A-1" }]);
    expect(await fileOnce(r.deps, "p1", card)).toBeNull();
    expect(createCalls(r.t.one)).toBe(1);
    r.close();
  });
});
