import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CardStage } from "../../../src/core/card-stage.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import type { Store } from "../../../src/core/store.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";
import { fakeProbe } from "../../helpers/preflight.ts";

type T = Awaited<ReturnType<typeof engineerRepo>>;
type CardRow = ReturnType<Store["getCard"]>;

const refusal = (card: string) =>
  `devd spawn: refused: card ${card} is in Done; an explicit decision needs --override --reason "<text>"; nothing was created\n`;

/** The `cards` row each seeded card had before the run, per test repo. */
const seeded = new WeakMap<T, Map<string, CardRow>>();

/** Gives the card a `cards` row, landed or not. */
function seedCard(t: T, card: string, mergeTime: number | null) {
  t.db((s) =>
    s.insertCardIfMissing({
      card_id: CardId.parse(card),
      repo: "r",
      card_class: null,
      spawn_time: null,
      merge_time: mergeTime,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    }),
  );
  const row = t.db((s) => s.getCard(CardId.parse(card)));
  seeded.set(t, (seeded.get(t) ?? new Map()).set(card, row));
}

/** Stores the card's own stage: a person or devd moved the card there before the run. */
function storeStage(t: T, card: string, stage: CardStage) {
  t.db((s) => s.setCardStage(card, s.cardStage(card), stage, "seed"));
}

const spawn = (t: T, card: string) =>
  t.cli(["spawn", "engineer", "--card", card, "--project", "p1"]);

function expectNothingCreated(t: T, card: string) {
  expect(t.runner.specs).toHaveLength(0);
  t.db((s) => {
    expect(s.listSessions().filter((r) => r.card_id === card)).toHaveLength(0);
    expect(s.listWorktrees().filter((w) => w.card_id === card)).toHaveLength(0);
  });
  expect(t.tracker.calls.filter((c) => c.op === "setState")).toHaveLength(0);
  t.db((s) => {
    expect(s.getCardText(card, "one")).toBeNull();
    // The card's row is as it was before the run: absent when it was never seeded.
    expect(s.getCard(CardId.parse(card))).toEqual(seeded.get(t)?.get(card) ?? null);
  });
}

function expectStarted(t: T, card: string, res: { code: number; out: string }) {
  expect(res.code).toBe(0);
  expect(t.runner.specs).toHaveLength(1);
  t.db((s) => {
    expect(res.out).toBe(`hq/eng:${card}\n`);
    expect(s.listSessions().filter((r) => r.card_id === card && r.status !== "gone")).toHaveLength(
      1,
    );
    expect(s.listWorktrees().filter((w) => w.card_id === card)).toHaveLength(1);
  });
}

function cacheApproved(t: T) {
  const description = t.tracker.descriptions.get("A-1") ?? "";
  t.approveSpec();
  t.db((s) =>
    s.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "one",
      title: t.tracker.cards.get("A-1")?.title ?? "Greet",
      description,
      saved_at: t.clock.now(),
    }),
  );
}

const setStates = (t: T) => t.tracker.calls.filter((c) => c.op === "setState");

/** Rewrites the config so project p1 has no tracker connection. */
function dropConnection(t: T) {
  const path = join(t.repo.home, ".devd", "config.json");
  const cfg = { claude_model: "claude-opus-5-5", projects: { p1: { repo: t.repo.dir } } };
  writeFileSync(path, JSON.stringify(cfg));
}

describe("devd spawn engineer refuses a landed card", () => {
  test("a landed card in Done is refused after one card read", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Done",
      "Greet",
      "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    seedCard(t, "A-1", 5);
    const res = await spawn(t, "A-1");
    expect(res).toEqual({ code: 1, out: "", err: refusal("A-1") });
    expectNothingCreated(t, "A-1");
    expect(t.tracker.calls).toEqual([{ op: "card", id: "A-1" }]);
  });

  test("an unlanded row or no row starts, and moves the card", async () => {
    for (const row of [false, true]) {
      const t = await engineerRepo();
      if (row) seedCard(t, "A-1", null);
      const res = await spawn(t, "A-1");
      expectStarted(t, "A-1", res);
      expect(setStates(t)).toHaveLength(1);
      expect(setStates(t)[0]).toMatchObject({ id: "A-1", stateId: "s-progress" });
    }
  });

  test("with no tracker connection the same rules hold", async () => {
    const landed = await engineerRepo();
    dropConnection(landed);
    seedCard(landed, "A-1", 5);
    storeStage(landed, "A-1", "in_review");
    expect((await spawn(landed, "A-1")).err).toContain("In Review after landing");
    expectNothingCreated(landed, "A-1");

    for (const row of [false, true]) {
      const t = await engineerRepo();
      cacheApproved(t);
      dropConnection(t);
      if (row) seedCard(t, "A-1", null);
      expectStarted(t, "A-1", await spawn(t, "A-1"));
    }
  });

  test("a landed card the tracker shows reopened starts, in each state but the done one", async () => {
    const cases: [string, CardStage][] = [
      ["In Progress", "in_progress"],
      ["Todo", "todo"],
    ];
    for (const [state, stage] of cases) {
      const t = await engineerRepo();
      t.tracker.put(
        "A-1",
        state,
        "Greet",
        "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
      );
      t.approveSpec();
      seedCard(t, "A-1", 5);
      storeStage(t, "A-1", stage);
      expectStarted(t, "A-1", await spawn(t, "A-1"));
    }
    const shipped = await engineerRepo();
    useStates(shipped, "Shipped", "In Progress");
    shipped.tracker.put(
      "A-1",
      "Done",
      "Greet",
      "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    seedCard(shipped, "A-1", 5);
    storeStage(shipped, "A-1", "done");
    expect((await spawn(shipped, "A-1")).err).toContain("Done after landing");
    expect(shipped.runner.specs).toHaveLength(0);
  });

  test("only the requested card's row counts", async () => {
    const a = await engineerRepo();
    seedCard(a, "A-1", 5);
    seedCard(a, "A-2", null);
    expectStarted(a, "A-2", await spawn(a, "A-2"));
    expect(setStates(a)).toHaveLength(1);
    expect(setStates(a)[0]).toMatchObject({ id: "A-2", stateId: "s-progress" });

    const b = await engineerRepo();
    b.tracker.put(
      "A-2",
      "Done",
      "Other",
      "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    seedCard(b, "A-2", 5);
    seedCard(b, "A-1", null);
    expect(await spawn(b, "A-2")).toEqual({ code: 1, out: "", err: refusal("A-2") });
    expectNothingCreated(b, "A-2");
    expect(b.tracker.calls).toEqual([{ op: "card", id: "A-2" }]);
  });

  test("a TL spawn does not run the check", async () => {
    const t = await engineerRepo();
    seedCard(t, "A-1", 5);
    const res = await t.cli(["spawn", "tl", "--project", "p1"]);
    expect(res.code).toBe(0);
    expect(res.err).not.toContain("refused");
    expect(t.runner.specs).toHaveLength(1);
    t.db((s) => {
      const live = s.listSessions().filter((r) => r.role === "tl" && r.status !== "gone");
      expect(live).toHaveLength(1);
      expect(res.out).toBe("hq/tl:p1\n");
    });
  });
});

const doneRefusal = (card: string, state = "Done") =>
  `devd spawn: refused: card ${card} is in ${state}; an explicit decision needs --override --reason "<text>"; nothing was created\n`;

/** Rewrites the connection's done and in_progress state names. */
function useStates(t: T, done: string, inProgress: string) {
  const path = join(t.repo.home, ".devd", "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  cfg.connections.one.states = { ...cfg.connections.one.states, done, in_progress: inProgress };
  writeFileSync(path, JSON.stringify(cfg));
}

async function expectDoneRefused(
  t: T,
  args = ["spawn", "engineer", "--card", "A-1", "--project", "p1"],
) {
  const res = await t.cli(args);
  expect(res).toEqual({ code: 1, out: "", err: doneRefusal("A-1") });
  expectNothingCreated(t, "A-1");
  return res;
}

describe("devd spawn engineer refuses a card the tracker shows as done", () => {
  test("no cards row, tracker state Done: refused after one card read", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Done",
      "Greet",
      "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    await expectDoneRefused(t);
    expect(t.tracker.calls).toEqual([{ op: "card", id: "A-1" }]);
    t.db((s) => expect(s.getCard(CardId.parse("A-1"))).toBeNull());
  });

  test("a cards row with no merge_time is refused the same way", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Done",
      "Greet",
      "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    seedCard(t, "A-1", null);
    await expectDoneRefused(t);
  });

  for (const done of ["Released", "Shipped"]) {
    test(`the configured done state ${done} refuses; another Done does not`, async () => {
      const a = await engineerRepo();
      useStates(a, done, "Building");
      a.tracker.put(
        "A-1",
        done,
        "Greet",
        "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
      );
      const res = await a.cli(["spawn", "engineer", "--card", "A-1", "--project", "p1"]);
      expect(res).toEqual({ code: 1, out: "", err: doneRefusal("A-1", done) });
      expectNothingCreated(a, "A-1");

      const b = await engineerRepo();
      useStates(b, done, "Building");
      b.tracker.put(
        "A-1",
        "Done",
        "Greet",
        "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
      );
      b.approveSpec();
      expectStarted(b, "A-1", await spawn(b, "A-1"));
      expect(setStates(b)).toHaveLength(1);
      expect(setStates(b)[0]).toMatchObject({ id: "A-1", stateId: "s-building" });
    });
  }

  test("a Todo card starts as before", async () => {
    const t = await engineerRepo();
    const res = await spawn(t, "A-1");
    expectStarted(t, "A-1", res);
    expect(res.err).toBe("");
    expect(setStates(t)).toHaveLength(1);
    expect(setStates(t)[0]).toMatchObject({ id: "A-1", stateId: "s-progress" });
  });

  test("a TL spawn makes no tracker call", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Done", "Greet", "text");
    const res = await t.cli(["spawn", "tl", "--project", "p1"]);
    expect(res.code).toBe(0);
    expect(res.out).toBe("hq/tl:p1\n");
    expect(t.runner.specs).toHaveLength(1);
    t.db((s) =>
      expect(s.listSessions().filter((r) => r.role === "tl" && r.status !== "gone")).toHaveLength(
        1,
      ),
    );
    expect(t.tracker.calls).toEqual([]);
  });

  test("a tracker outage does not refuse", async () => {
    const t = await engineerRepo();
    cacheApproved(t);
    t.tracker.failWith = { kind: "request-failed", detail: "the fake tracker is down" };
    const res = await spawn(t, "A-1");
    expect(res.code).toBe(0);
    expect(t.runner.specs).toHaveLength(1);
    expect(res.err).not.toContain("refused");
  });

  test("a missing API key does not refuse", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Done",
      "Greet",
      "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    cacheApproved(t);
    const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--project", "p1"], t.repo.dir, {
      DEVD_TEST_KEY_ONE: undefined,
    });
    expect(res.code).toBe(0);
    expect(t.runner.specs).toHaveLength(1);
    expect(res.err).not.toContain("refused");
    expect(t.tracker.calls).toEqual([]);
  });

  test("a landed card in Done gets the landing line after one card read", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Done",
      "Greet",
      "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    seedCard(t, "A-1", 5);
    expect(await spawn(t, "A-1")).toEqual({ code: 1, out: "", err: refusal("A-1") });
    expectNothingCreated(t, "A-1");
    expect(t.tracker.calls).toEqual([{ op: "card", id: "A-1" }]);
  });

  test("with no connection the tracker factory is never used", async () => {
    const t = await engineerRepo();
    cacheApproved(t);
    dropConnection(t);
    seedCard(t, "A-1", null);
    expectStarted(t, "A-1", await spawn(t, "A-1"));
    expect(t.built).toEqual([]);
    expect(t.tracker.calls).toEqual([]);
  });

  test("the legacy allow-done flag cannot replace a reasoned admission decision", async () => {
    for (const landed of [false, true]) {
      const t = await engineerRepo();
      t.tracker.put(
        "A-1",
        "Done",
        "Greet",
        "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
      );
      if (landed) seedCard(t, "A-1", 5);
      const result = await t.cli([
        "spawn",
        "engineer",
        "--card",
        "A-1",
        "--project",
        "p1",
        "--allow-done",
      ]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("is in Done");
      expectNothingCreated(t, "A-1");
    }
  });

  test("--allow-done is a usage error for a TL and the EM, and the usage names it", async () => {
    const t = await engineerRepo();
    for (const args of [
      ["spawn", "tl", "--project", "p1", "--allow-done"],
      ["spawn", "em", "--allow-done"],
    ]) {
      const res = await t.cli(args);
      expect(res.code).toBe(2);
      expect(res.out).toBe("");
      expect(res.err.startsWith("devd spawn: --allow-done applies to an Engineer only")).toBe(true);
      expect(res.err).toContain("--allow-done                       Engineer only");
    }
    expect(t.runner.specs).toHaveLength(0);
    const bad = await t.cli(["spawn", "engineer", "--card", "A-1", "--bogus"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("--allow-done");
  });

  test("--allow-done does not skip preflight", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Done",
      "Greet",
      "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
    );
    const cfgPath = join(t.repo.home, ".devd", "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.projects.p1.min_engineer_cores = 4;
    writeFileSync(cfgPath, JSON.stringify(cfg));
    t.machine.probe = fakeProbe({ cores: 3 });
    const res = await t.cli([
      "spawn",
      "engineer",
      "--card",
      "A-1",
      "--project",
      "p1",
      "--allow-done",
    ]);
    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err.startsWith("devd spawn: refused, nothing was created:")).toBe(true);
    expectNothingCreated(t, "A-1");
    expect(t.tracker.calls).toEqual([]);
  });
});

describe("devd spawn engineer refuses a canceled card", () => {
  const setups: [string | undefined, string][] = [
    [undefined, "Canceled"],
    ["Dropped", "Dropped"],
  ];
  for (const [key, name] of setups) {
    test(`a card in ${name} is refused, also with --allow-done`, async () => {
      const t = await engineerRepo();
      const path = join(t.repo.home, ".devd", "config.json");
      const cfg = JSON.parse(readFileSync(path, "utf8"));
      if (key !== undefined) cfg.connections.one.states.canceled = key;
      writeFileSync(path, JSON.stringify(cfg));
      t.tracker.put(
        "A-1",
        "",
        "Greet",
        "text\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: It greets.",
        {
          state: { id: "s-x", name, type: "canceled" },
        },
      );
      for (const more of [[], ["--allow-done"]]) {
        const res = await t.cli(["spawn", "engineer", "--card", "A-1", "--project", "p1", ...more]);
        expect(res.code).toBe(1);
        expect(res.err).toBe(
          `devd spawn: refused: card A-1 is in ${name}; an explicit decision needs --override --reason "<text>"; nothing was created\n`,
        );
      }
      expectNothingCreated(t, "A-1");
    });
  }
});
