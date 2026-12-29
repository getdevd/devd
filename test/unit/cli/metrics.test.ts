import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { BUCKET_NAMES, type CardRow, SessionBuckets, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

function row(id: string, cls: CardRow["card_class"], fields: Partial<CardRow> = {}): CardRow {
  return {
    card_id: CardId.parse(id),
    repo: "r",
    card_class: cls,
    spawn_time: null,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
    ...fields,
  };
}

function withTurns(verify: number): SessionBuckets {
  return SessionBuckets.parse(
    Object.fromEntries(
      BUCKET_NAMES.map((n) => [
        n,
        {
          turns: n === "verify" ? verify : 0,
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        },
      ]),
    ),
  );
}

function fixtureHome(): string {
  const home = tempDir();
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  // Class 1-3: turns 10, null, 30. T10 writes 2 % of reads; T30 writes 16 %.
  s.upsertCard(row("T10", "1-3", { cache_read_tokens: 100_000, cache_creation_tokens: 2_000 }));
  s.upsertCard(row("TNULL", "1-3"));
  s.upsertCard(row("T30", "1-3", { cache_read_tokens: 100_000, cache_creation_tokens: 16_000 }));
  // A card just over the threshold: the flag uses the unrounded quotient.
  s.upsertCard(row("EDGE", "11+", { cache_read_tokens: 100_000, cache_creation_tokens: 15_004 }));
  // Class 4-10: every card has null turns.
  s.upsertCard(row("N1", "4-10"));
  s.upsertCard(row("N2", "4-10"));
  for (const [card, turns] of [
    ["T10", 10],
    ["T30", 30],
  ] satisfies [string, number][]) {
    s.insertSession({
      session_id: `${card}-session`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: card,
      cwd: "/x",
      status: "gone",
      started_at: 1,
    });
    s.recordSessionBuckets(`${card}-session`, withTurns(turns));
  }
  s.close();
  return home;
}

async function metrics(args: readonly string[], home: string) {
  let out = "";
  const deps: CliDeps = {
    clock: new FakeClock(1),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("not used");
    },
    reviewer: () => {
      throw new Error("not used");
    },
    verifyResults: () => {
      throw new Error("not used");
    },
    runner: () => {
      throw new Error("not used");
    },
    git: () => {
      throw new Error("not used");
    },
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
  };
  const code = await main(["metrics", ...args], deps);
  return { code, out };
}

describe("devd metrics turns and cache writes", () => {
  test("json shows turns, ratio, flags and median turns", async () => {
    const { code, out } = await metrics(["--json"], fixtureHome());
    expect(code).toBe(0);
    const report = JSON.parse(out);
    const card = (id: string) => report.cards.find((c: { card_id: string }) => c.card_id === id);
    expect(card("T10")).toMatchObject({ turns: 10, cache_write_ratio: 0.02, flags: [] });
    expect(card("T30")).toMatchObject({
      turns: 30,
      cache_write_ratio: 0.16,
      flags: ["cache-churn"],
    });
    expect(card("EDGE")).toMatchObject({ cache_write_ratio: 0.15, flags: ["cache-churn"] });
    expect(card("TNULL")).toMatchObject({
      turns: "no data",
      cache_write_ratio: "no data",
      flags: [],
    });
    const cls = (c: string) =>
      report.classes.find((x: { card_class: string }) => x.card_class === c);
    expect(cls("1-3").median_turns).toBe(20);
    expect(cls("4-10").median_turns).toBe("no data");
  });

  test("text shows turns, cache writes, flags and median turns", async () => {
    const { out } = await metrics([], fixtureHome());
    const line = (id: string) => out.split("\n").find((l) => l.startsWith(`${id} `)) ?? "";
    expect(line("T10")).toContain("turns 10  cache writes 2.0 % of reads");
    expect(line("T10")).not.toContain("flags");
    expect(line("T30")).toContain("flags cache-churn");
    expect(line("TNULL")).toContain("turns no data  cache writes no data");
    expect(out).toContain("median turns 20");
    expect(out).toContain("median turns no data");
  });
});
