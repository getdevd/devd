import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type SessionRole, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 9, 21, 12);

function seeded(limit?: number): string {
  const home = tempDir();
  if (limit !== undefined) {
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ usage: { weekly_limit: limit } }),
    );
  }
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW));
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  s.upsertCard({
    card_id: CardId.parse("A-1"),
    repo: "r",
    card_class: null,
    spawn_time: null,
    merge_time: NOW - 1000,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  const rows: [SessionRole, string | null, number][] = [
    ["engineer", "A-1", 100],
    ["em", "A-1", 50],
    ["em", null, 30],
    ["tl", null, 20],
    ["groomer", null, 10],
  ];
  rows.forEach(([role, card, tokens], i) => {
    s.insertSession({
      session_id: `s${i}`,
      name: `n${i}`,
      role,
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: `h${i}`,
      cwd: "/x",
      status: "gone",
      started_at: NOW - 3_600_000,
    });
    s.recordSessionUsage(`s${i}`, {
      input_tokens: tokens,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 0,
    });
  });
  s.close();
  return home;
}

async function metrics(home: string) {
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
  const code = await main(["metrics", "--json"], deps);
  expect(code).toBe(0);
  const usage = out === "" ? undefined : JSON.parse(out).usage;
  expect(usage).toBeDefined();
  return { code, usage };
}

test("devd metrics reports every usage figure on the seeded store", async () => {
  const { code, usage } = await metrics(seeded(1000));
  expect(code).toBe(0);
  expect(usage.direct).toEqual({ "A-1": 150 });
  expect(usage.coordination).toBe(50);
  expect(usage.coordination_per_landed_card).toBe(50);
  expect(usage.unattributed).toBe(10);
  expect(usage.week_tokens).toBe(210);
  expect(usage.week_share_percent).toBe(21);
});

test("without a limit the share is null and says why", async () => {
  const { usage } = await metrics(seeded());
  expect(usage.week_share_percent).toBeNull();
  expect(usage.week_share_note).toContain("usage.weekly_limit");
});
