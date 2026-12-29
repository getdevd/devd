import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { engineerRepo } from "../../helpers/engineer-repo.ts";

type T = Awaited<ReturnType<typeof engineerRepo>>;

const ENTRY = "D1 | scope: any | topic: naming | reason: owner chose it";
const CRITERIA = "## Acceptance criteria\nC1 | kind: pre-merge | assert: it greets\n";
const DECIDED = `Greet.\n\n## Decided\n- ${ENTRY}\n`;
const GOOD = `${DECIDED}\n${CRITERIA}`;
const BAD = `${"Greet the user by name.\n".repeat(400)}\n## Decided\n- prose, not an entry\n\n${CRITERIA}`;

const spawn = (t: T, extra: readonly string[] = []) =>
  t.cli(["spawn", "engineer", "--card", "A-1", "--project", "p1", ...extra]);

function expectNothingCreated(t: T) {
  expect(t.runner.specs).toHaveLength(0);
  expect(existsSync(join(t.repo.home, ".devd", "briefs", "A-1.md"))).toBe(false);
  expect(existsSync(join(t.repo.dir, ".devd", "worktrees", "A-1"))).toBe(false);
  t.db((s) => {
    expect(s.listSessions().filter((r) => r.card_id === "A-1")).toHaveLength(0);
    expect(s.listWorktrees().filter((w) => w.card_id === "A-1")).toHaveLength(0);
    expect(s.getCardText("A-1", "one")).toBeNull();
  });
}

describe("devd spawn engineer refuses a malformed Decided block", () => {
  test("a prose bullet is refused with the line, and nothing is created", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Todo", "Greet", BAD);
    const res = await spawn(t);
    expect(res.code).toBe(1);
    expect(res.err).toContain("refused: card A-1 has a malformed Decided section");
    expect(res.err).toContain("line 403");
    expect(res.err).toEndWith("; nothing was created\n");
    expectNothingCreated(t);
  });

  test("--allow-done does not skip it", async () => {
    const t = await engineerRepo();
    t.tracker.put("A-1", "Todo", "Greet", BAD);
    const res = await spawn(t, ["--allow-done"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("malformed Decided section");
    expectNothingCreated(t);
  });

  test("a well-formed block and a card with no block start", async () => {
    for (const text of [GOOD, `Greet the user.\n\n${CRITERIA}`]) {
      const t = await engineerRepo();
      t.tracker.put("A-1", "Todo", "Greet", text);
      t.approveSpec();
      const res = await spawn(t);
      expect(res.code).toBe(0);
      t.db((s) => {
        expect(s.listSessions().filter((r) => r.card_id === "A-1")).toHaveLength(1);
      });
    }
  });
});

describe("devd spawn engineer refuses a malformed criterion record", () => {
  const card = (criteria: string) => `${DECIDED}\n## Acceptance criteria\n${criteria}\n`;

  test("0. is refused, with and without --allow-done, and nothing is created", async () => {
    for (const extra of [[], ["--allow-done"]]) {
      const t = await engineerRepo();
      t.tracker.put(
        "A-1",
        "Todo",
        "Greet",
        card("C1 | kind: unit | assert: a\nC0 | kind: unit | assert: b"),
      );
      const res = await spawn(t, extra);
      expect(res.code).toBe(1);
      expect(res.err).toContain("refused: card A-1 has a malformed criterion record, line");
      expect(res.err).toContain("expected C2, found C0");
      expect(res.err).toEndWith("; nothing was created\n");
      expectNothingCreated(t);
    }
  });

  test("whole numbers start one session", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Todo",
      "Greet",
      card("C1 | kind: unit | assert: a\nC2 | kind: unit | assert: b"),
    );
    t.approveSpec();
    const res = await spawn(t);
    expect(res.code).toBe(0);
    t.db((s) => {
      expect(s.listSessions().filter((r) => r.card_id === "A-1")).toHaveLength(1);
    });
  });
});

describe("devd spawn engineer refuses a card with no numbered criteria", () => {
  const TEXT =
    "devd spawn: refused: card A-1 has no numbered acceptance criteria; nothing was created\n";

  test("an empty heading and no heading are refused with the text, and nothing is created", async () => {
    for (const text of ["Greet.\n\n## Acceptance criteria\n\n", "Greet the user."]) {
      const t = await engineerRepo();
      t.tracker.put("A-1", "Todo", "Greet", text);
      const res = await spawn(t);
      expect(res.code).toBe(1);
      expect(res.err).toBe(TEXT);
      expectNothingCreated(t);
    }
  });

  test("one numbered item starts, and a failed read does not refuse", async () => {
    const t = await engineerRepo();
    t.tracker.put(
      "A-1",
      "Todo",
      "Greet",
      "Greet.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: it greets\n",
    );
    t.approveSpec();
    expect((await spawn(t)).code).toBe(0);
    const down = await engineerRepo();
    down.tracker.put("A-1", "Todo", "Greet", "Greet.");
    down.tracker.failWith = { kind: "request-failed", detail: "down" };
    expect((await spawn(down)).err).not.toContain("numbered acceptance criteria");
  });
});

test("spawn requires the latest matching spec PASS, and a reasoned override is audited", async () => {
  for (const state of ["Todo", "Done"]) {
    const t = await engineerRepo();
    t.tracker.put("A-9", state, "Work", GOOD);
    const args = ["spawn", "engineer", "--card", "A-9", "--project", "p1"];
    const refused = await t.cli(args);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain(state === "Done" ? "is in Done" : "no passed spec review");
    expect(t.runner.specs).toHaveLength(0);
    expect((await t.cli([...args, "--override", "--reason", "r"])).code).toBe(0);
    t.db((s) => {
      expect(s.listSessions().filter((r) => r.card_id === "A-9")).toHaveLength(1);
      expect(s.eventsOfKind("card.override").at(-1)?.data).toMatchObject({
        card: "A-9",
        action: "spawn",
        actor: "cli",
        reason: "r",
      });
    });
  }
});
test("a malformed Decided block is still refused with a reasoned override", async () => {
  const t = await engineerRepo();
  t.tracker.put("A-1", "Todo", "Greet", BAD);
  const result = await spawn(t, ["--override", "--reason", "r"]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("malformed Decided section");
  expectNothingCreated(t);
});

test("a tracker outage cannot bypass malformed saved content with an override", async () => {
  const t = await engineerRepo();
  t.db((s) =>
    s.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "one",
      title: "t",
      description:
        "## Decided\n- malformed\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: works",
      saved_at: 1,
    }),
  );
  t.tracker.failWith = { kind: "request-failed", detail: "down" };
  const result = await t.cli(["spawn", "engineer", "--card", "A-1", "--override", "--reason", "r"]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("Decided");
  expect(t.runner.specs).toHaveLength(0);
});

test("an override cannot start when no card text can be validated during a tracker outage", async () => {
  const t = await engineerRepo();
  // No card text is cached, so nothing can be validated.
  const raw = new Database(t.dbPath);
  raw.run("DELETE FROM card_texts WHERE card_id = 'A-1'");
  raw.run("DELETE FROM card_state WHERE card_id = 'A-1'");
  raw.close();
  t.tracker.failWith = { kind: "request-failed", detail: "down" };
  const result = await spawn(t, ["--override", "--reason", "continue"]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("tracker unavailable and no saved card text");
  expectNothingCreated(t);
});
