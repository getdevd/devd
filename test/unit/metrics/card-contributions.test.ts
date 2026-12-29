/**
 * The card report lists one contribution per concrete session, even when a handoff reuses the
 * name, and a turn replayed through the usage store is still one record.
 */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type CardRow, type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = Date.UTC(2026, 10, 27, 12);
const START = NOW - 3_600_000;
const usage = (i: number, cr: number, cc: number, o: number) => ({
  input_tokens: i,
  cache_read_tokens: cr,
  cache_creation_tokens: cc,
  output_tokens: o,
});

function openStore(home: string) {
  mkdirSync(join(home, ".devd"), { recursive: true });
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(NOW));
  if (!opened.ok) throw new Error("store did not open");
  return opened.value;
}

const session = (id: string, over: Partial<NewSession> = {}): NewSession => ({
  session_id: id,
  name: `eng:${id}`,
  role: "engineer",
  card_id: `C-${id}`,
  project: null,
  machine: "w1",
  runtime: "remote",
  handle: id,
  cwd: "/x",
  status: "running",
  started_at: START,
  ...over,
});

async function metrics(home: string, args: string[] = []) {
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
  await main(["metrics", ...args], deps);
  return out;
}

const card = (id: string): CardRow => ({
  card_id: CardId.parse(id),
  repo: "r",
  card_class: null,
  spawn_time: START,
  merge_time: null,
  wall_time_ms: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
});

const codexTurn = {
  id: "codex-1500",
  model: "gpt-5.5",
  tool: "codex",
  cli_version: "0.200.0",
  at: START + 1,
  usage: usage(100, 1_000, 0, 400),
};

const secondTurn = { ...codexTurn, id: "codex-2600", at: START + 3, usage: usage(50, 500, 0, 550) };

const records = (json: string) =>
  JSON.parse(json).contributions.map(
    (c: { session_id: string; turns: number; tokens: number; turn_records: unknown }) => [
      c.session_id,
      c.turns,
      c.tokens,
      c.turn_records,
    ],
  );

test("two same-name sessions list their own runner, and a replayed turn counts once", async () => {
  const home = tempDir();
  const store = openStore(home);
  store.upsertCard(card("C-1"));
  store.insertSession(session("s1", { name: "eng:C-1", card_id: "C-1", status: "gone" }), {
    at: START,
  });
  store.insertSession(session("s2", { name: "eng:C-1", card_id: "C-1" }), { at: START });
  store.recordSegmentMessages("s1", [codexTurn, secondTurn]);
  store.recordSegmentMessages("s2", [
    {
      id: "m1",
      model: "claude-sonnet-5-5",
      tool: "claude",
      cli_version: "2.1.330",
      at: START + 2,
      usage: usage(10, 20, 30, 40),
    },
  ]);
  const before = await metrics(home, ["--card", "C-1"]);
  const beforeJson = await metrics(home, ["--card", "C-1", "--json"]);
  expect(store.recordSegmentMessages("s1", [codexTurn])).toBe(0);
  store.close();
  const after = await metrics(home, ["--card", "C-1"]);
  const afterJson = await metrics(home, ["--card", "C-1", "--json"]);
  const lines = after.split("\n").filter((l) => l.startsWith("contribution "));
  expect(lines).toEqual([
    "contribution card C-1 session eng:C-1 (s1): runner codex  model gpt-5.5  version 0.200.0  2 turns  2600 tokens",
    "contribution card C-1 session eng:C-1 (s2): runner claude  model claude-sonnet-5-5  version 2.1.330  1 turns  100 tokens",
  ]);
  expect(after).toEqual(before);
  // The structured report names each turn, so one chosen turn can be found among several.
  const [codex] = records(afterJson);
  expect(codex).toEqual([
    "s1",
    2,
    2600,
    [
      { id: "codex-1500", at: START + 1, tokens: 1500 },
      { id: "codex-2600", at: START + 3, tokens: 1100 },
    ],
  ]);
  expect(records(afterJson)).toEqual(records(beforeJson));
  expect(records(afterJson)[1]).toEqual(["s2", 1, 100, [{ id: "m1", at: START + 2, tokens: 100 }]]);
});
