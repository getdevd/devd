import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { weekEnd, weekStart } from "../../../src/metrics/usage.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 9, 21, 12);
const START = NOW - 3_600_000;

function run(home: string, args: string[]) {
  let out = "";
  const nope = () => {
    throw new Error("not used");
  };
  const deps: CliDeps = {
    clock: new FakeClock(NOW),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: nope,
    reviewer: nope,
    verifyResults: nope,
    runner: nope,
    git: nope,
    codeHost: nope,
    readStdin: async () => "",
  };
  return main(["metrics", ...args], deps).then((code) => ({ code, out }));
}

function store(
  home: string,
  runtime: string,
  sessionId: string,
  wakes: [number, string][],
  priced = true,
) {
  mkdirSync(join(home, ".devd"), { recursive: true });
  const prices = { fake: { m: { input: 3, cache_read: 0.3, cache_write: 3.75, output: 15 } } };
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify(priced ? { usage: { prices } } : {}),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW));
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  s.insertSession({
    session_id: sessionId,
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime,
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: START,
  });
  s.close();
  const db = new Database(join(home, ".devd", "devd.db"));
  for (const [time, cause] of wakes)
    db.query("INSERT INTO tl_wakes (time, session, cause) VALUES (?, 'tl:p', ?)").run(time, cause);
  db.close();
}

test("a fake usage source shows in the cost report with no other change", async () => {
  const home = tempDir();
  store(home, "fake", "s1", [
    [START + 10, "msg"],
    [START + 20, "tick"],
  ]);
  const turn = (at: number) => ({
    runtime: "fake",
    model: "m",
    at,
    input: 1_000_000,
    cache_read: 1_000_000,
    cache_write: 1_000_000,
    output: 1_000_000,
  });
  const seam = await import("../../../src/metrics/usage-source.ts").catch(() => null);
  expect(seam?.registerUsageSource).toBeDefined();
  if (seam === null) throw new Error("usage-source module is missing");
  const { registerUsageSource, unregisterUsageSource } = seam;
  registerUsageSource({
    runtime: "fake",
    turns: () => [turn(START + 11), turn(START + 12), turn(START + 21), turn(START + 22)],
  });
  try {
    const { code, out } = await run(home, []);
    expect(code).toBe(0);
    expect(out).toContain("cost cause msg: $44.1000");
    expect(out).toContain("cost cause tick: $44.1000");
    expect(out).toContain("cost total all: $88.2000");
    const json = JSON.parse((await run(home, ["--json"])).out);
    expect(json.cost.total.cost_usd).toBeCloseTo(88.2);
    expect(json.usage.coordination).toBe(16_000_000);
  } finally {
    unregisterUsageSource("fake");
  }
});

test("a runtime with no usage source is listed as unpriced", async () => {
  const home = tempDir();
  store(home, "mystery", "s2", []);
  const { out } = await run(home, []);
  expect(out).toContain("unpriced: no usage found");
});

test("a Claude transcript is priced per wake cause and the causes sum to the total", async () => {
  const home = tempDir();
  store(home, "claude", "s3", [
    [START + 1000, "msg"],
    [START + 3000, "tick"],
  ]);
  // The fixture price table is for runtime "fake"; add the claude row.
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      usage: {
        prices: { claude: { cm: { input: 3, cache_read: 0.3, cache_write: 3.75, output: 15 } } },
      },
    }),
  );
  const projects = join(home, ".claude", "projects", "proj");
  mkdirSync(projects, { recursive: true });
  const entry = (id: string, at: number) =>
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(at).toISOString(),
      message: {
        id,
        model: "cm",
        usage: {
          input_tokens: 1_000_000,
          cache_read_input_tokens: 2_000_000,
          cache_creation_input_tokens: 1_000_000,
          output_tokens: 100_000,
        },
      },
    });
  writeFileSync(
    join(projects, "s3.jsonl"),
    [START + 1500, START + 2000, START + 3500, START + 4000]
      .map((t, i) => entry(`m${i}`, t))
      .join("\n"),
  );
  // One turn: 3 + 0.6 + 3.75 + 1.5 = 8.85 USD; two per cause = 17.7; total 35.4.
  const { out } = await run(home, []);
  expect(out).toContain("cost cause msg: $17.7000");
  expect(out).toContain("cost cause tick: $17.7000");
  expect(out).toContain("cost total all: $35.4000");
});

test("the JSON keeps every pre-change field with its value", async () => {
  const home = tempDir();
  store(home, "fake", "s4", [], false);
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW));
  if (!opened.ok) throw new Error("store did not open");
  opened.value.upsertCard({
    card_id: CardId.parse("A-1"),
    repo: "r",
    card_class: null,
    spawn_time: NOW - 7_200_000,
    merge_time: NOW - 3_600_000,
    wall_time_ms: 3_600_000,
    input_tokens: 10,
    cache_read_tokens: 20,
    cache_creation_tokens: 30,
    output_tokens: 40,
  });
  opened.value.close();
  const json = JSON.parse((await run(home, ["--json"])).out);
  expect(Object.keys(json).sort()).toEqual([
    "attention",
    "cards",
    "classes",
    "cost",
    "defects",
    "usage",
  ]);
  expect(json.cards).toEqual([
    {
      card_id: "A-1",
      repo: "r",
      card_class: "no data",
      spawn_time: "2026-10-21T10:00:00.000Z",
      merge_time: "2026-10-21T11:00:00.000Z",
      wall_time_minutes: 60,
      tokens: { input: 10, cache_read: 20, cache_creation: 30, output: 40, total: 100 },
      buckets: "no data",
      turns: "no data",
      cache_write_ratio: 1.5,
      flags: ["cache-churn"],
      review: {
        calls: 0,
        unmetered_calls: 0,
        rate_limited: 0,
        no_verdict: 0,
        input: 0,
        cache_read: 0,
        cache_creation: 0,
        output: 0,
        total: 0,
      },
      verify: {
        attempts: 0,
        passed: 0,
        failed: 0,
        inconclusive: 0,
        duration_ms: 0,
        causes: { real: 0, flaky: 0, duplicate: 0, unknown: 0 },
      },
      all_tokens_total: 100,
      blocks: 0,
      resumes: 0,
      owner_prompts: 0,
      scorecard: {
        pmv: null,
        spec_rounds: null,
        review_rounds: null,
        waivers: null,
        verify_failures: null,
        owner_asks: null,
      },
    },
  ]);
  expect(json.classes).toEqual([
    {
      card_class: "no data",
      cards: 1,
      median_wall_time_minutes: 60,
      median_tokens: 100,
      median_turns: "no data",
    },
  ]);
  expect(json.defects).toEqual({ defects: 0, mature_cards: 0, rate: null });
  expect(json.attention).toEqual({ owner_prompts: 0, cards: 1, cards_without_prompts: ["A-1"] });
  expect(json.usage).toEqual({
    window: { start: weekStart(NOW), end: weekEnd(NOW) },
    direct: {},
    coordination: 0,
    coordination_per_landed_card: 0,
    coordination_per_landed_card_note: null,
    unattributed: 0,
    tokens_per_landed_card_24h: null,
    landed_cards_24h: 0,
    week_tokens: 0,
    weekly_limit: null,
    week_share_percent: null,
    week_share_note: "usage.weekly_limit is not configured",
  });
});
