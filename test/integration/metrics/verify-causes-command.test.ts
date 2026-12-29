import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { type CardRow, Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

type Attempt = [card: string, tree: string, outcome: string];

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

function fixture(): string {
  const home = tempDir();
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!opened.ok) throw new Error("store did not open");
  const s = opened.value;
  s.upsertCard(card("A-1"));
  const list: Attempt[] = [
    ["A-1", "A", "failed"],
    ["A-1", "A", "failed"],
    ["A-1", "A", "passed"],
    ["A-1", "B", "passed"],
  ];
  for (const [i, [id, tree, outcome]] of list.entries()) {
    s.appendEvent("verify.attempt", {
      card: id,
      attempt: i + 1,
      outcome,
      duration_ms: 3000,
      error_code: null,
      tree,
    });
  }
  s.close();
  return home;
}

const MAIN = join(import.meta.dir, "../../../src/cli/main.ts");

/** Runs the real `devd metrics` with its own home; the deadline kills the process. */
async function metrics(args: readonly string[], home: string): Promise<string> {
  const run = await exec({
    cmd: process.execPath,
    args: [MAIN, "metrics", ...args],
    purpose: "test: devd metrics",
    // hygiene-allow real-deadline: metrics ends in well under a second; the deadline only cuts a hung child.
    timeoutMs: 10_000,
    cwd: home,
    env: childEnv(home),
  });
  expect(run.timedOut).toBe(false);
  expect(run.exitCode).toBe(0);
  return run.stdout;
}

describe("devd metrics verify causes", () => {
  test("text and JSON show the counts of one stored fixture", async () => {
    const home = fixture();
    expect(await metrics([], home)).toContain(
      "verify 4 attempts 12 s (real 2, flaky 1, duplicate 1, unknown 0)",
    );
    const json = JSON.parse(await metrics(["--json"], home));
    expect(json.cards[0].verify.causes).toEqual({ real: 2, flaky: 1, duplicate: 1, unknown: 0 });
  });
});
