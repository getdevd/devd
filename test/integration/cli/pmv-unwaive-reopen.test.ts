import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { type FinishCtx, finishLanded } from "../../../src/tick/done.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "c".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

test("reopen, then unwaive, keeps the card open; a new waiver lets the tick finish it", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, "key\n");
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    linear: { key_file: keyFile },
  };
  // The child's config has no tracker key, so `pmv waive` posts no card comment.
  const { linear: _key, ...childConfig } = config;
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(childConfig));
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const card = CardId.parse("A-1");
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(card, COMMIT);
  store.recordPmvVerdict(
    {
      card_id: card,
      commit_sha: COMMIT,
      verdict: "CANNOT_JUDGE",
      criteria: JSON.stringify([
        { n: 1, verdict: "PASS", evidence: "ok" },
        { n: 8, verdict: "FAIL", evidence: "no key" },
      ]),
    },
    USAGE,
  );
  // The waiver exists; no CANNOT_JUDGE notice message was ever stored.
  store.appendEvent("pmv.waived", {
    card: "A-1",
    commit: COMMIT,
    criterion: 8,
    reason: "no staging",
    by: "owner",
  });
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "In Review");
  const { factory } = fakeFactory({ c: fake });
  const run = async (argv: readonly string[]) => {
    const res = await exec({
      cmd: process.execPath,
      args: [join(REPO_ROOT, "src/cli/main.ts"), ...argv],
      purpose: "test: pmv reopen, unwaive and waive entry point",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 10_000,
      env: childEnv(home),
    });
    return { code: res.exitCode, err: res.stderr };
  };
  const ctx: FinishCtx = {
    config,
    env: { HOME: home },
    tracker: factory,
    store,
    failed: false,
    tally: newTally(),
  };
  const flags = ["--card", "A-1"];
  const reopen = await run(["pmv", "reopen", ...flags, "--reason", "criterion rewritten"]);
  expect(reopen).toEqual({ code: 0, err: "" });
  const unwaive = await run([
    "pmv",
    "unwaive",
    ...flags,
    "--criterion",
    "8",
    "--reason",
    "redo it",
  ]);
  expect(unwaive).toEqual({ code: 0, err: "" });

  await finishLanded(ctx, clock, "p");
  expect(fake.cards.get("A-1")?.state.name).toBe("In Review");

  const waive = await run([
    "pmv",
    "waive",
    ...flags,
    "--criterion",
    "8",
    "--reason",
    "owner agreed",
  ]);
  expect(waive).toEqual({ code: 0, err: "" });
  await finishLanded(ctx, clock, "p");
  expect(fake.cards.get("A-1")?.state.name).toBe("Done");
  store.close();
});
