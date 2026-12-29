import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, wallSeconds } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;

function run(home: string, args: readonly string[]) {
  return exec({
    cmd: process.execPath,
    args: [join(REPO_ROOT, "src/cli/main.ts"), ...args],
    purpose: "test: scan entry point",
    // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
    timeoutMs: 10_000,
    env: childEnv(home),
  });
}

test("the real entry point scans gone rows without a runner", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5" }),
  );
  const clock = new FakeClock(wallSeconds() * 1000 - HOUR);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const rows: [string, "blocked" | "done"][] = [
    ["A-3", "blocked"],
    ["A-6", "done"],
  ];
  for (const [card, reason] of rows) {
    const id = `00000000-0000-4000-8000-00000000000${card.at(-1)}`;
    store.insertSession({
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
    if (card === "A-3")
      store.appendEvent("card.blocked", { session: id, card, reason: "needs a key" });
    store.recordSessionExit(id, reason);
  }
  store.close();
  const res = await run(home, ["scan", "--tl", "p", "--json"]);
  expect(res.exitCode).toBe(0);
  expect(res.stderr).toBe("");
  expect(res.stdout).toBe(
    `${JSON.stringify({
      rows: [
        {
          address: "hq/eng:A-3",
          card_id: "A-3",
          machine: "hq",
          state: "gone",
          exit_reason: "blocked",
          idle_s: null,
          quiet_s: null,
          tool_running: null,
          blocked_reason: "needs a key",
          unread_count: 0,
          unread_age_s: null,
          attention: "blocked",
          error: null,
        },
      ],
    })}\n`,
  );
  const bad = await run(home, ["scan"]);
  expect(bad.exitCode).toBe(2);
}, 40_000);
