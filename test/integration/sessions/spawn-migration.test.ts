import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnCommand } from "../../../src/cli/spawn.ts";
import { CardId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import type { ExitReason } from "../../../src/core/store.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { specPass } from "../../helpers/spec-pass.ts";

type T = Awaited<ReturnType<typeof engineerRepo>>;

const TOPIC = "adds a store migration";
const text = (topic = TOPIC, section = "Decided", goal = "Goal.") =>
  `${goal}\n\n## ${section}\n- D1 | scope: any | topic: ${topic} | reason: needed\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: it works\n`;
const MARKED = text();
const refusal = (card: string, other: string) =>
  `devd spawn: refused: card ${card} adds a store migration while ${other} is in progress; nothing was created\n`;

// Migration tests begin with an approved spec; admission itself is covered separately.
const spawn = (t: T, card: string, project = "p1") => {
  t.approveSpec(card);
  return t.cli(["spawn", "engineer", "--card", card, "--project", project]);
};
const started = (t: T, card: string) =>
  t.db((s) => s.eventsOfKind("card.migration-started")).filter((e) => e.data.card === card);

/** A repo where the cards are in Todo with the given texts, and M1 (A-1) is in progress. */
async function withM1(cards: Record<string, string> = {}): Promise<T> {
  const t = await engineerRepo();
  t.tracker.put("A-1", "Todo", "M1", MARKED);
  for (const [id, body] of Object.entries(cards)) t.tracker.put(id, "Todo", id, body);
  expect((await spawn(t, "A-1")).code).toBe(0);
  return t;
}

function expectNothingCreated(t: T, card: string, specs: number) {
  expect(t.runner.specs).toHaveLength(specs);
  expect(existsSync(join(t.repo.home, ".devd", "briefs", `${card}.md`))).toBe(false);
  expect(existsSync(t.worktree(card))).toBe(false);
  t.db((s) => {
    expect(s.listSessions().filter((r) => r.card_id === card)).toHaveLength(0);
    // Reading an approved spec may cache its text; no execution artifacts are created.
    expect(String(s.getCardText(card, "one")?.card_id)).toBe(card);
  });
  expect(started(t, card)).toHaveLength(0);
}

describe("devd spawn refuses a second store-migration card", () => {
  test("is refused with the exact text and creates nothing", async () => {
    const t = await withM1({ "A-2": MARKED });
    const res = await spawn(t, "A-2");
    expect(res.code).toBe(1);
    expect(res.err).toBe(refusal("A-2", "A-1"));
    expectNothingCreated(t, "A-2", 1);
  });

  test("the marker table", async () => {
    const cases: [string, string, boolean][] = [
      ["Decided topic", text(), true],
      ["Accepted topic", text(TOPIC, "Accepted"), true],
      [
        "no marker",
        "Goal.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: it works\n",
        false,
      ],
      ["only in the goal", text("naming", "Decided", `Goal: ${TOPIC}.`), false],
      ["only in a reason", text(`naming | reason: ${TOPIC}`), false],
      ["another topic", text("no store migration"), false],
    ];
    for (const [name, body, marked] of cases) {
      const t = await withM1({ "A-2": body });
      const res = await spawn(t, "A-2");
      expect([name, res.code]).toEqual([name, marked ? 1 : 0]);
      if (marked) expect(res.err).toBe(refusal("A-2", "A-1"));
      else expect(started(t, "A-2")).toHaveLength(0);
    }
  });

  const startsAfter = async (t: T) => {
    const res = await spawn(t, "A-2");
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(started(t, "A-2")).toHaveLength(1);
    expect(started(t, "A-2")[0]?.data).toEqual({ card: "A-2", project: "p1" });
  };

  test("starts when M1 has a landing", async () => {
    const t = await withM1({ "A-2": MARKED });
    t.db((s) =>
      s.recordMerge({
        card_id: CardId.parse("A-1"),
        repo: "r",
        merge_time: 2_000_000,
        card_class: "1-3",
      }),
    );
    await startsAfter(t);
  });

  test("starts when M1 has a card.done event", async () => {
    const t = await withM1({ "A-2": MARKED });
    t.db((s) => s.appendEvent("card.done", { card: "A-1" }));
    await startsAfter(t);
  });

  test("starts when the tracker shows M1 done", async () => {
    const t = await withM1({ "A-2": MARKED });
    t.tracker.put("A-1", "Done", "M1", MARKED);
    await startsAfter(t);
  });

  test("starts when the tracker shows M1 canceled", async () => {
    const t = await withM1({ "A-2": MARKED });
    t.tracker.put("A-1", "Todo", "M1", MARKED, {
      state: { id: "s-cx", name: "Canceled", type: "canceled" },
    });
    await startsAfter(t);
  });

  test("starts when M1 has no Engineer row", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-2", "Todo", "M2", MARKED);
    t.db((s) => s.appendEvent("card.migration-started", { card: "A-1", project: "p1" }));
    await startsAfter(t);
  });

  test("starts when M1 has a row but no event", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Todo",
      "M1",
      "Goal.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: it works\n",
    );
    t.tracker.put("A-2", "Todo", "M2", MARKED);
    expect((await spawn(t, "A-1")).code).toBe(0);
    await startsAfter(t);
  });

  const reasons: (ExitReason | null)[] = ["blocked", "stop", null];
  for (const reason of reasons) {
    test(`a gone M1 row (exit ${reason}) still counts`, async () => {
      const t = await withM1({ "A-2": MARKED });
      t.db((s) => {
        const row = s.listSessions().find((r) => r.card_id === "A-1");
        s.recordSessionExit(row?.session_id ?? "", reason);
      });
      const res = await spawn(t, "A-2");
      expect(res.err).toBe(refusal("A-2", "A-1"));
    });
  }

  test("a waiting-in-hook M1 row counts", async () => {
    const t = await withM1({ "A-2": MARKED });
    t.db((s) => s.setSessionLive(s.listSessions()[0]?.session_id ?? "", "waiting-in-hook"));
    expect((await spawn(t, "A-2")).err).toBe(refusal("A-2", "A-1"));
  });
});

describe("devd spawn migration pre-read", () => {
  test("a failed read of M1 refuses; a failed read of M2 does not", async () => {
    const t = await withM1({ "A-2": MARKED });
    const real = t.tracker.card.bind(t.tracker);
    t.tracker.card = async (id) =>
      id === "A-1" ? err({ kind: "request-failed", detail: "down" }) : real(id);
    // M1 done in the tracker would free M2, but its read fails, so it stays in progress.
    t.tracker.put("A-1", "Done", "M1", MARKED);
    expect((await spawn(t, "A-2")).err).toBe(refusal("A-2", "A-1"));
    // M1 is in progress again, so only M2's unreadable text can let it start.
    t.tracker.put("A-1", "Todo", "M1", MARKED);
    t.tracker.card = async (id) =>
      id === "A-2" ? err({ kind: "request-failed", detail: "down" }) : real(id);
    const res = await spawn(t, "A-2");
    expect(res.code).toBe(0);
    expect(started(t, "A-2")).toHaveLength(0);
  });

  test("M1 is read through the connection of its own project", async () => {
    const t = await withM1({ "A-2": MARKED });
    const two = new FakeTracker([
      { id: "s-todo", name: "Todo" },
      { id: "s-progress", name: "In Progress" },
      { id: "s-done", name: "Done" },
    ]);
    two.put("A-2", "Todo", "M2", MARKED);
    const configPath = join(t.repo.home, ".devd", "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.connections.two = {
      ...config.connections.one,
      team: "B",
      api_key_env: "DEVD_TEST_KEY_TWO",
    };
    config.projects.p2 = { repo: config.projects.p1.repo, connection: "two" };
    await Bun.write(configPath, JSON.stringify(config));
    t.tracker.put("A-1", "Done", "M1", MARKED);
    const { factory } = fakeFactory({ one: t.tracker, two });
    const { deps, err: stderr } = t.depsOf(t.repo.dir, { DEVD_TEST_KEY_TWO: "k2" });
    t.db((s) => specPass(s, "A-2", two.descriptions.get("A-2") ?? "", two.cards.get("A-2")?.title));
    const code = await spawnCommand(["engineer", "--card", "A-2", "--project", "p2"], {
      ...deps,
      tracker: factory,
    });
    expect(stderr()).toBe("");
    expect(code).toBe(0);
    expect(t.tracker.calls.some((c) => c.op === "card" && c.id === "A-1")).toBe(true);
    expect(two.calls.some((c) => c.op === "card" && c.id === "A-1")).toBe(false);
    expect(started(t, "A-2")[0]?.data).toEqual({ card: "A-2", project: "p2" });
  });
});

describe("devd spawn migration race", () => {
  test("two overlapping marked spawns start one Engineer", { timeout: 20_000 }, async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Done", "M1", MARKED);
    for (const id of ["A-3", "A-4"]) t.tracker.put(id, "Todo", id, MARKED);
    t.db((s) => s.appendEvent("card.migration-started", { card: "A-1", project: "p1" }));
    t.db((s) =>
      s.insertSession({
        session_id: "11111111-1111-4111-8111-111111111111",
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        machine: "hq",
        runtime: "fake",
        handle: "h",
        cwd: "/x",
        status: "running",
        started_at: 1,
      }),
    );
    // The first M1 read of the A-4 spawn pauses after it answers: its pre-read is done.
    let armed = true;
    let reached: () => void = () => {};
    const paused = new Promise<void>((r) => {
      reached = r;
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const real = t.tracker.card.bind(t.tracker);
    t.tracker.card = async (id) => {
      const got = await real(id);
      if (id === "A-1" && armed) {
        armed = false;
        reached();
        await gate;
      }
      return got;
    };
    const m4 = spawn(t, "A-4");
    try {
      // The test's own timeout bounds the wait; m4 ending first fails the assertion.
      const first = await Promise.race([paused.then(() => "paused"), m4.then(() => "finished")]);
      expect(first).toBe("paused");
      const m3 = await spawn(t, "A-3");
      expect(m3.code).toBe(0);
    } finally {
      release();
    }
    const res = await m4;
    expect(res.err).toBe(refusal("A-4", "A-3"));
    expect(started(t, "A-4")).toHaveLength(0);
    expect(t.runner.specs).toHaveLength(1);
  });
});

describe("devd spawn migration faults", () => {
  test("an event that cannot be written starts nothing and leaves no row", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Todo", "M1", MARKED);
    const deps = t.depsOf().deps;
    const { Store } = await import("../../../src/core/store.ts");
    const append = Store.prototype.appendEvent;
    Store.prototype.appendEvent = function (kind, data) {
      if (kind === "card.migration-started") throw new Error("disk full");
      return append.call(this, kind, data);
    };
    try {
      const code = await spawnCommand(["engineer", "--card", "A-1", "--project", "p1"], deps);
      expect(code).toBe(1);
    } finally {
      Store.prototype.appendEvent = append;
    }
    expect(t.runner.specs).toHaveLength(0);
    t.db((s) => expect(s.listSessions()).toHaveLength(0));
    expect(started(t, "A-1")).toHaveLength(0);
  });
});

describe("the TL role text", () => {
  test("step 3 names the marker", () => {
    const tl = readFileSync(join(import.meta.dir, "../../../roles/tl.md"), "utf8");
    expect(tl).toContain("`adds a store migration`");
  });
});
