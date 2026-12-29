import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { parseSince } from "../../../src/cli/metrics.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type CardRow, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { median, tokenTotal } from "../../../src/metrics/report.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;

/** Local wall-clock time on the fixture day, as epoch milliseconds. */
function at(hours: number, minutes: number): number {
  return new Date(2026, 9, 12, hours, minutes).getTime();
}

function row(id: string, fields: Partial<CardRow>): CardRow {
  return {
    card_id: CardId.parse(id),
    repo: "example-handle2/sandbox",
    card_class: null,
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

function merged(h: number, m: number, wallMin: number) {
  return {
    merge_time: at(h, m),
    spawn_time: at(h, m) - wallMin * MIN,
    wall_time_ms: wallMin * MIN,
  };
}

const FIXTURE: readonly CardRow[] = [
  row("A", {
    card_class: "1-3",
    ...merged(10, 30, 30),
    input_tokens: 100,
    cache_read_tokens: 1000,
    cache_creation_tokens: 0,
    output_tokens: 50,
  }),
  row("B", {
    card_class: "1-3",
    ...merged(12, 0, 50),
    input_tokens: 300,
    cache_read_tokens: 3000,
    cache_creation_tokens: 200,
    output_tokens: 150,
  }),
  row("D", { card_class: "1-3", ...merged(15, 0, 70), input_tokens: 100 }),
  row("C", { card_class: "4-10", ...merged(14, 0, 20) }),
];

/** A HOME whose ~/.devd/devd.db holds the fixture cards. */
function fixtureHome(): string {
  const home = tempDir();
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!opened.ok) throw new Error("store did not open");
  for (const r of FIXTURE) opened.value.upsertCard(r);
  opened.value.close();
  return home;
}

async function metrics(args: readonly string[], home: string) {
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(at(16, 0)),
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
      throw new Error("metrics never reaches a tracker");
    },
    reviewer: () => {
      throw new Error("metrics never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  };
  const code = await main(["metrics", ...args], deps);
  return { code, out, err };
}

const NO = "no data";

describe("devd metrics --json on the fixture", () => {
  test("per-card totals and per-class medians; missing values are 'no data', never 0", async () => {
    const { code, out } = await metrics(["--json"], fixtureHome());
    expect(code).toBe(0);
    const report = JSON.parse(out);
    const card = (id: string) => report.cards.find((c: { card_id: string }) => c.card_id === id);

    expect(card("A").tokens).toEqual({
      input: 100,
      cache_read: 1000,
      cache_creation: 0,
      output: 50,
      total: 1150,
    });
    expect(card("A").wall_time_minutes).toBe(30);
    expect(card("B").tokens.total).toBe(3650);
    expect(card("D").tokens).toEqual({
      input: 100,
      cache_read: NO,
      cache_creation: NO,
      output: NO,
      total: NO,
    });
    expect(card("C").tokens).toEqual({
      input: NO,
      cache_read: NO,
      cache_creation: NO,
      output: NO,
      total: NO,
    });
    expect(report.classes).toEqual([
      {
        card_class: "1-3",
        cards: 3,
        median_wall_time_minutes: 50,
        median_tokens: 2400,
        median_turns: NO,
      },
      {
        card_class: "4-10",
        cards: 1,
        median_wall_time_minutes: 20,
        median_tokens: NO,
        median_turns: NO,
      },
    ]);
  });

  test("--card B prints only B", async () => {
    const { out } = await metrics(["--card", "B", "--json"], fixtureHome());
    const report = JSON.parse(out);
    expect(report.cards.map((c: { card_id: string }) => c.card_id)).toEqual(["B"]);
  });

  test("--since 11:00 prints B, C and D and leaves A out", async () => {
    const { out } = await metrics(["--since", "11:00", "--json"], fixtureHome());
    const report = JSON.parse(out);
    expect(report.cards.map((c: { card_id: string }) => c.card_id)).toEqual(["B", "C", "D"]);
  });

  test("--since keeps a card merged exactly at that time", async () => {
    const { out } = await metrics(["--since", "10:30", "--json"], fixtureHome());
    expect(JSON.parse(out).cards).toHaveLength(4);
  });

  test("text output prints one line per card and 'no data' for missing values", async () => {
    const { code, out } = await metrics([], fixtureHome());
    expect(code).toBe(0);
    const lines = out.trim().split("\n");
    // 8 card and class lines, then the 6 usage lines
    expect(lines).toHaveLength(14);
    const c = lines.find((l) => l.startsWith("C "));
    expect(c).toContain(
      "tokens no data (input no data, cache read no data, cache creation no data, output no data)",
    );
    const a = lines.find((l) => l.startsWith("A "));
    expect(a).toContain("tokens 1150 (input 100, cache read 1000, cache creation 0, output 50)");
    expect(lines).toContain(
      "class 1-3: 3 card(s), median wall 50 min, median tokens 2400, median turns no data",
    );
    expect(lines).toContain(
      "class 4-10: 1 card(s), median wall 20 min, median tokens no data, median turns no data",
    );
  });

  test("a bad --since is a usage error", async () => {
    const { code, err } = await metrics(["--since", "yesterday"], fixtureHome());
    expect(code).toBe(2);
    expect(err).toContain("--since");
  });

  test("an invalid config is refused with the key named", async () => {
    const home = fixtureHome();
    await Bun.write(join(home, ".devd", "config.json"), JSON.stringify({ db_paht: "x" }));
    const { code, err } = await metrics([], home);
    expect(code).toBe(2);
    expect(err).toContain("db_paht: unknown key");
  });

  test("the real entry point reads the store under HOME", async () => {
    const home = fixtureHome();
    const res = await exec({
      cmd: process.execPath,
      args: [join(REPO_ROOT, "src/cli/main.ts"), "metrics", "--card", "A", "--json"],
      purpose: "test: metrics entry point",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 30_000,
      env: childEnv(home),
    });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout).cards[0].tokens.total).toBe(1150);
  }, 40_000);
});

/** A HOME whose store holds the fixture cards and the stop events `seed` writes. */
function stopsHome(seed: (store: Store, clock: FakeClock) => void): string {
  const home = tempDir();
  const clock = new FakeClock(at(9, 0));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store did not open");
  for (const r of FIXTURE) opened.value.upsertCard(r);
  seed(opened.value, clock);
  opened.value.close();
  return home;
}

function addSession(store: Store, id: string, card: string) {
  store.insertSession({
    session_id: id,
    name: `eng-${id}`,
    role: "engineer",
    card_id: card,
    project: null,
    machine: "local",
    runtime: "claude",
    handle: id,
    cwd: "/nonexistent",
    status: "running",
    started_at: 1,
  });
}

function resume(store: Store, id: string) {
  store.recordSessionExit(id, null);
  expect(store.markSessionResumed(id)).toBe(true);
}

const block = (store: Store, card: string) =>
  store.appendEvent("card.blocked", { card, session: "s", reason: "q" });

type StopCard = { card_id: string; blocks: number; resumes: number };
const stopsOf = (out: string) => {
  const report: { cards: StopCard[] } = JSON.parse(out);
  return Object.fromEntries(report.cards.map((c) => [c.card_id, [c.blocks, c.resumes]]));
};

describe("devd metrics blocks and resumes", () => {
  test("counts per card and prints the footer", async () => {
    const home = stopsHome((store) => {
      addSession(store, "sa", "A");
      block(store, "A");
      block(store, "A");
      resume(store, "sa");
      block(store, "Z");
    });
    const { out } = await metrics([], home);
    const lines = out.trim().split("\n");
    expect(lines.find((l) => l.startsWith("A "))).toContain("blocks 2  resumes 1");
    expect(lines.find((l) => l.startsWith("B "))).toContain("blocks 0  resumes 0");
    expect(lines.at(-2)).toBe("stops: 2 blocks, 1 resumes over 4 card(s)");
  });

  test("a resume of another card's session does not count; three resumes count three", async () => {
    const home = stopsHome((store) => {
      addSession(store, "sa", "A");
      addSession(store, "sb", "B");
      resume(store, "sb");
      for (let i = 0; i < 3; i++) resume(store, "sa");
    });
    const { out } = await metrics(["--json"], home);
    expect(stopsOf(out)).toMatchObject({ A: [0, 3], B: [0, 1], C: [0, 0] });
  });

  test("--since counts events at and after the cutoff; --card limits the footer", async () => {
    const home = stopsHome((store, clock) => {
      addSession(store, "sa", "A");
      addSession(store, "sb", "B");
      // The cutoff is 10:00; B merged at 12:00 and A at 10:30, so both stay in the report.
      for (const minute of [59, 60, 61]) {
        clock.advance(at(9, minute) - clock.now());
        block(store, "B");
        resume(store, "sb");
        block(store, "A");
        resume(store, "sa");
      }
    });
    const since = await metrics(["--since", "10:00", "--json"], home);
    expect(stopsOf(since.out)).toMatchObject({ A: [2, 2], B: [2, 2] });
    const text = await metrics(["--since", "10:00"], home);
    expect(text.out).toContain("stops: 4 blocks, 4 resumes over 4 card(s)");
    const one = await metrics(["--card", "A"], home);
    expect(one.out).toContain("stops: 3 blocks, 3 resumes over 1 card(s)");
  });

  test("--json keeps every old key and adds numeric blocks and resumes", async () => {
    const { out } = await metrics(["--json"], fixtureHome());
    for (const c of JSON.parse(out).cards) {
      expect(Object.keys(c)).toEqual([
        "card_id",
        "repo",
        "card_class",
        "spawn_time",
        "merge_time",
        "wall_time_minutes",
        "tokens",
        "buckets",
        "turns",
        "cache_write_ratio",
        "flags",
        "review",
        "verify",
        "all_tokens_total",
        "blocks",
        "resumes",
        "owner_prompts",
        "scorecard",
      ]);
      expect(c.owner_prompts).toBe(0);
      expect(c.blocks).toBe(0);
      expect(c.resumes).toBe(0);
    }
  });

  test("no footer when no card is shown", async () => {
    const { out } = await metrics(["--card", "Q"], fixtureHome());
    expect(out).not.toContain("stops:");
    expect(out).not.toContain("attention:");
    expect(out).toContain("week share: null (usage.weekly_limit is not configured)");
  });
});

const prompt = (store: Store, session: string, card: string) =>
  store.appendEvent("owner_prompt", { session, role: "engineer", card, prompt_length: 5 });

describe("devd metrics attention", () => {
  const seed = (store: Store) => {
    addSession(store, "sa1", "A");
    addSession(store, "sa2", "A");
    addSession(store, "sb", "B");
    for (const id of ["sa1", "sa1", "sa2"]) prompt(store, id, "A");
    for (let i = 0; i < 4; i++) prompt(store, "sb", "B");
    prompt(store, "nosuch", "A");
  };

  test("counts per card and prints the attention footer", async () => {
    const home = stopsHome(seed);
    const { out } = await metrics(["--json"], home);
    const report = JSON.parse(out);
    const counts = Object.fromEntries(
      report.cards.map((c: { card_id: string; owner_prompts: number }) => [
        c.card_id,
        c.owner_prompts,
      ]),
    );
    expect(counts).toEqual({ A: 3, B: 4, C: 0, D: 0 });
    expect(report.attention).toEqual({
      owner_prompts: 7,
      cards: 4,
      cards_without_prompts: ["C", "D"],
    });
    const text = (await metrics([], home)).out.trim().split("\n");
    expect(text.find((l) => l.startsWith("A "))).toEndWith("owner prompts 3");
    expect(text.at(-1)).toBe("attention: 7 owner prompts over 4 card(s), 2 with none");
  });

  test("--since and --card limit the counts", async () => {
    const home = stopsHome((store, clock) => {
      addSession(store, "sa1", "A");
      addSession(store, "sb", "B");
      prompt(store, "sa1", "A");
      clock.advance(at(10, 30) - clock.now());
      prompt(store, "sa1", "A");
      prompt(store, "sb", "B");
    });
    const since = JSON.parse((await metrics(["--since", "10:00", "--json"], home)).out);
    expect(since.attention).toEqual({
      owner_prompts: 2,
      cards: 4,
      cards_without_prompts: ["C", "D"],
    });
    const one = JSON.parse((await metrics(["--card", "A", "--json"], home)).out);
    expect(one.attention).toEqual({ owner_prompts: 2, cards: 1, cards_without_prompts: [] });
  });
});

describe("devd metrics gate cost", () => {
  function gateHome(): string {
    const home = tempDir();
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!opened.ok) throw new Error("store did not open");
    const store = opened.value;
    store.upsertCard(
      row("G", {
        input_tokens: 100,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 0,
      }),
    );
    const usage = {
      input_tokens: 100,
      cache_read_tokens: 20,
      cache_creation_tokens: 0,
      output_tokens: 10,
    };
    store.appendEvent("review.call", { card: "G", outcome: "FAIL", ...usage });
    store.appendEvent("review.call", { card: "G", outcome: "PASS", ...usage });
    for (let i = 1; i <= 3; i++) {
      store.appendEvent("verify.attempt", {
        card: "G",
        attempt: i,
        outcome: "passed",
        duration_ms: 1000,
        error_code: null,
      });
    }
    store.close();
    return home;
  }

  test("text and JSON carry the same review and verify numbers", async () => {
    const home = gateHome();
    const json = JSON.parse((await metrics(["--json"], home)).out);
    expect(json.cards[0].review).toMatchObject({ calls: 2, unmetered_calls: 0, total: 260 });
    expect(json.cards[0].verify).toMatchObject({ attempts: 3, duration_ms: 3000 });
    expect(json.cards[0].all_tokens_total).toBe(360);
    const text = (await metrics([], home)).out;
    expect(text).toContain("review 260 tokens (2 calls, 0 unmetered)");
    expect(text).toContain("verify 3 attempts 3 s");
  });
});

describe("metrics helpers", () => {
  test("a token total needs all four fields; a zero counts as present", () => {
    expect(
      tokenTotal(
        row("Z", {
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        }),
      ),
    ).toBe(0);
    expect(tokenTotal(row("Y", { input_tokens: 5 }))).toBeNull();
  });

  test("median skips missing values and is null when none exist", () => {
    expect(median([1150, null, 3650])).toBe(2400);
    expect(median([30, 50, 70])).toBe(50);
    expect(median([null, null])).toBeNull();
    expect(median([])).toBeNull();
  });

  test("--since reads HH:MM as today in local time, and ISO dates", () => {
    const now = at(16, 0);
    expect(parseSince("11:00", now)).toBe(at(11, 0));
    expect(parseSince("2026-10-12T11:00:00Z", now)).toBe(Date.parse("2026-10-12T11:00:00Z"));
    expect(parseSince("25:00", now)).toBeNull();
    expect(parseSince("soon", now)).toBeNull();
  });
});

describe("devd metrics built-in prices", () => {
  test("a Claude turn of a built-in model is priced with no price row in the config", async () => {
    const home = tempDir();
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(at(15, 0)));
    if (!opened.ok) throw new Error("store did not open");
    opened.value.insertSession({
      session_id: "s-haiku",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: at(15, 0),
    });
    opened.value.close();
    const projects = join(home, ".claude", "projects", "proj");
    mkdirSync(projects, { recursive: true });
    writeFileSync(
      join(projects, "s-haiku.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(at(15, 30)).toISOString(),
        message: {
          id: "m0",
          model: "claude-haiku-4-5-20251001",
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 1_000_000,
          },
        },
      }),
    );
    const r = await metrics(["--since", new Date(at(14, 0)).toISOString()], home);
    expect(r.code).toBe(0);
    // 1M output tokens at the built-in 5 USD per million.
    expect(r.out).toContain("cost total all: $5.0000");
    expect(r.out).toContain("cost unpriced tokens: 0");
  });
});
