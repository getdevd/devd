/**
 * A card's report names each contributor: the runner, model and CLI version that ran its turns,
 * per session, so a retry, a resume and a handoff to another runner stay visible.
 */
import { expect, test } from "bun:test";
import type { TurnRow } from "../../../src/core/store.ts";

async function load() {
  const mod = await import("../../../src/metrics/contributions.ts").catch(() => null);
  expect(mod?.contributionsOf).toBeDefined();
  if (mod === null) throw new Error("no contributions module");
  return mod;
}

const turn = (over: Partial<TurnRow>): TurnRow => ({
  message_id: `codex-${over.at ?? 1}`,
  model: "gpt-5.5",
  tool: "codex",
  cli_version: "0.200.0",
  at: 1,
  input_tokens: 10,
  cache_read_tokens: 20,
  cache_creation_tokens: 0,
  output_tokens: 5,
  ...over,
});

test("a Codex session and a Claude handoff are two contributors with their own runner and model", async () => {
  const { contributionsOf, contributionLine } = await load();
  const codex = contributionsOf({ session_id: "s1", name: "eng:C-1", card_id: "C-1" }, [
    turn({ at: 1 }),
    turn({ at: 2 }),
  ]);
  const claude = contributionsOf({ session_id: "s2", name: "eng:C-1", card_id: "C-1" }, [
    turn({ tool: "claude", model: "claude-sonnet-5-5", cli_version: null }),
  ]);
  expect(codex).toEqual([
    {
      card: "C-1",
      session_id: "s1",
      session: "eng:C-1",
      runner: "codex",
      model: "gpt-5.5",
      version: "0.200.0",
      turns: 2,
      tokens: 70,
      turn_records: [
        { id: "codex-1", at: 1, tokens: 35 },
        { id: "codex-2", at: 2, tokens: 35 },
      ],
    },
  ]);
  expect(contributionLine(claude[0] ?? expect.unreachable())).toBe(
    "contribution card C-1 session eng:C-1 (s2): runner claude  model claude-sonnet-5-5  version unknown  1 turns  35 tokens",
  );
});

test("a turn stored before runners were recorded counts as Claude, and a session without a card has none", async () => {
  const { contributionsOf } = await load();
  expect(
    contributionsOf({ session_id: "s3", name: "s", card_id: "C-1" }, [turn({ tool: null })])[0]
      ?.runner,
  ).toBe("claude");
  expect(contributionsOf({ session_id: "s4", name: "tl", card_id: null }, [turn({})])).toEqual([]);
});
