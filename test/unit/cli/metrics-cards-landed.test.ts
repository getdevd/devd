import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { registerUsageSource, unregisterUsageSource } from "../../../src/metrics/usage-source.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = Date.UTC(2026, 11, 7, 1, 0);
const MIN = 60_000;

function seeded(): string {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const prices = { fake: { m: { input: 0, cache_read: 0.1, cache_write: 0, output: 0 } } };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ usage: { prices } }));
  const clock = new FakeClock(START);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  const engineer = (card: string) =>
    s.insertSession({
      session_id: `s-${card}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: START,
    });
  const owner = (text: string) =>
    s.addMessage({ kind: "owner-line", type: "message", from: "owner", to: "em", text });
  const prompts = (card: string, n: number) => {
    for (let i = 0; i < n; i++)
      s.appendEvent("session.owner-prompt", { session: `s-${card}`, card });
  };
  for (const c of ["A-1", "A-2", "A-3"]) engineer(c);
  owner("A-1 please go on");
  prompts("A-1", 1);
  owner("A-2 please go on");
  prompts("A-2", 5);
  owner("A-1 and A-2 are alike");
  clock.advance(30 * MIN);
  s.appendEvent("card.landed", { card: "A-1", connection: "c" });
  clock.advance(60 * MIN);
  s.appendEvent("card.landed", { card: "A-2", connection: "c" });
  s.close();
  return home;
}

async function report(home: string, args: string[], tokens: Record<string, [string, number]>) {
  registerUsageSource({
    runtime: "fake",
    turns: (session) => {
      const [model, cache_read] = tokens[session.session_id.slice(2)] ?? ["m", 0];
      return [
        {
          runtime: "fake",
          model,
          at: START + MIN,
          input: 0,
          cache_read,
          cache_write: 0,
          output: 0,
        },
      ];
    },
  });
  try {
    let out = "";
    const nope = () => {
      throw new Error("not used");
    };
    const deps: CliDeps = {
      clock: new FakeClock(START + 3 * 60 * MIN),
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
    const code = await main(["metrics", "cards", "landed", ...args], deps);
    return { code, out };
  } finally {
    unregisterUsageSource("fake");
  }
}

const TOKENS: Record<string, [string, number]> = {
  "A-1": ["m", 1_000_000],
  "A-2": ["m", 3_000_000],
};

test("each landed card shows its minutes, USD and owner touches", async () => {
  const { code, out } = await report(seeded(), [], TOKENS);
  expect(code).toBe(0);
  expect(out).toContain("A-1 minutes 30 usd 0.10 touches 2\n");
  expect(out).toContain("A-2 minutes 90 usd 0.30 touches 6\n");
});

test("percentiles run over each column, with both touch sources counted", async () => {
  const { out } = await report(seeded(), [], TOKENS);
  expect(out).toContain("P50 minutes 30 usd 0.10 touches 2\n");
  expect(out).toContain("P99 minutes 90 usd 0.30 touches 6\n");
});

test("a message that names two cards counts for neither and shows in the total line", async () => {
  const { out } = await report(seeded(), ["--json"], TOKENS);
  expect(out).toContain("unattributed_messages");
  const json = JSON.parse(out);
  expect(json.unattributed_messages).toBe(1);
  expect(json.cards.map((c: { owner_messages: number }) => c.owner_messages)).toEqual([1, 1]);
  const text = (await report(seeded(), [], TOKENS)).out;
  expect(text).toContain("unattributed owner messages: 1\n");
});

test("a session whose model has no price row is unpriced, not 0.00", async () => {
  const { out } = await report(seeded(), ["--prefix", "A-1"], { "A-1": ["nomodel", 1_000_000] });
  expect(out).toContain("A-1 minutes 30 usd unpriced touches 2 (unpriced sessions: s-A-1)\n");
  expect(out).not.toContain("0.00");
});
