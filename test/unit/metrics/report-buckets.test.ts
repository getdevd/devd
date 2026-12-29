import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type CliDeps, EXIT_OK } from "../../../src/cli/deps.ts";
import { metricsCommand } from "../../../src/cli/metrics.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type CardRow, type SessionBuckets, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { bucketTable, EMPTY_BUCKET } from "../../helpers/bucket-table.ts";
import { NO_GIT } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENG = "11111111-1111-4111-8111-111111111111";
const TL = "22222222-2222-4222-8222-222222222222";

const card = (id: string): CardRow => ({
  card_id: CardId.parse(id),
  repo: "r",
  card_class: null,
  spawn_time: 1,
  merge_time: 5,
  wall_time_ms: 60_000,
  input_tokens: 1,
  cache_read_tokens: 2,
  cache_creation_tokens: 3,
  output_tokens: 4,
});

/** A table with the named buckets set, each to `[turns, input, cache_read, cache_creation, output]`. */
const withBuckets = (
  set: Record<string, [turns: number, input: number, read: number, create: number, out: number]>,
): SessionBuckets =>
  bucketTable((name) => {
    const [turns, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens] = set[
      name
    ] ?? [0, 0, 0, 0, 0];
    return {
      ...EMPTY_BUCKET,
      turns,
      input_tokens,
      cache_read_tokens,
      cache_creation_tokens,
      output_tokens,
    };
  });

function seed(tables: readonly [string, string, SessionBuckets][]): string {
  const home = tempDir();
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  expect(typeof s.recordSessionBuckets).toBe("function");
  s.upsertCard(card("A-1"));
  s.upsertCard(card("A-2"));
  for (const [id, cardId, table] of tables) {
    s.insertSession({
      session_id: id,
      name: `s:${id.slice(0, 4)}`,
      role: id === TL ? "tl" : "engineer",
      card_id: cardId,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    s.recordSessionBuckets(id, table);
  }
  s.close();
  return home;
}

async function metrics(args: readonly string[], home: string) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(10),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("not used");
    },
    reviewer: () => {
      throw new Error("not used");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("not used");
    },
    git: () => NO_GIT,
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
  };
  const code = await metricsCommand(args, deps);
  expect(code).toBe(EXIT_OK);
  expect(err).toBe("");
  return out;
}

const SIX_THREE_ONE = withBuckets({
  git: [2, 50, 100, 50, 100],
  verify: [1, 100, 200, 100, 200],
  file: [3, 10, 20, 30, 40],
});

describe("devd metrics buckets", () => {
  test("--json shows exact figures per bucket, and no data for a card without rows", async () => {
    const home = seed([[ENG, "A-1", SIX_THREE_ONE]]);
    const report = JSON.parse(await metrics(["--json"], home));
    const a1 = report.cards.find((c: { card_id: string }) => c.card_id === "A-1");
    const a2 = report.cards.find((c: { card_id: string }) => c.card_id === "A-2");
    expect(Object.keys(a1.buckets)).toEqual([
      "verify",
      "review",
      "ship",
      "pmv",
      "test-run",
      "git",
      "devd",
      "wait",
      "other",
      "file",
      "other-tool",
      "no-tool",
    ]);
    expect(a1.buckets.verify).toEqual({
      turns: 1,
      input: 100,
      cache_read: 200,
      cache_creation: 100,
      output: 200,
      total: 600,
    });
    expect(a1.buckets.git).toEqual({
      turns: 2,
      input: 50,
      cache_read: 100,
      cache_creation: 50,
      output: 100,
      total: 300,
    });
    expect(a1.buckets.file).toEqual({
      turns: 3,
      input: 10,
      cache_read: 20,
      cache_creation: 30,
      output: 40,
      total: 100,
    });
    expect(a1.buckets.review).toEqual({
      turns: 0,
      input: 0,
      cache_read: 0,
      cache_creation: 0,
      output: 0,
      total: 0,
    });
    expect(a2.buckets).toBe("no data");
  });

  test("the card's tokens object is the same with and without bucket rows", async () => {
    const without = JSON.parse(await metrics(["--json"], seed([])));
    const withRows = JSON.parse(
      await metrics(
        ["--json"],
        seed([
          [ENG, "A-1", SIX_THREE_ONE],
          [TL, "A-1", SIX_THREE_ONE],
        ]),
      ),
    );
    for (const [i, c] of withRows.cards.entries())
      expect(c.tokens).toEqual(without.cards[i].tokens);
    expect(withRows.cards[0].tokens).toEqual({
      input: 1,
      cache_read: 2,
      cache_creation: 3,
      output: 4,
      total: 10,
    });
  });

  test("a card sums its Engineer and its other sessions", async () => {
    const home = seed([
      [ENG, "A-1", SIX_THREE_ONE],
      [TL, "A-1", SIX_THREE_ONE],
    ]);
    const report = JSON.parse(await metrics(["--json", "--card", "A-1"], home));
    expect(report.cards[0].buckets.verify.total).toBe(1200);
    expect(report.cards[0].buckets.file.turns).toBe(6);
  });

  test("the text form is unchanged without --buckets", async () => {
    const home = seed([[ENG, "A-1", SIX_THREE_ONE]]);
    const plain = await metrics(["--card", "A-1"], home);
    expect(plain.split("\n").filter((l) => l !== "")).toHaveLength(
      plain.split("\n").filter((l) => !l.startsWith("  ") && l !== "").length,
    );
    expect(plain).not.toContain("6 turns");
  });

  test("--buckets lists non-empty buckets, most tokens first, with whole-number shares", async () => {
    const home = seed([[ENG, "A-1", SIX_THREE_ONE]]);
    const lines = (await metrics(["--buckets", "--card", "A-1"], home)).split("\n");
    expect(lines.slice(1, 4)).toEqual([
      "  verify  1 turns  600 tokens  60 %",
      "  git  2 turns  300 tokens  30 %",
      "  file  3 turns  100 tokens  10 %",
    ]);
    expect(lines.filter((l) => l.startsWith("  "))).toHaveLength(3);
  });

  test("--buckets shows 0 % for listed buckets with no tokens, and a card without rows adds no lines", async () => {
    const home = seed([[ENG, "A-1", withBuckets({ git: [2, 0, 0, 0, 0], wait: [1, 0, 0, 0, 0] })]]);
    const lines = (await metrics(["--buckets"], home)).split("\n");
    expect(lines.filter((l) => l.startsWith("  "))).toEqual([
      "  git  2 turns  0 tokens  0 %",
      "  wait  1 turns  0 tokens  0 %",
    ]);
  });
});
