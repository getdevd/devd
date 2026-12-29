import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "a".repeat(40);
const POSTED = "What: a `fix` for [unit] checks.\nWhy: x\nHow: y\nNext: none";
const RETURNED = "What: a `fix` for \\[unit\\] checks.\r\nWhy: x\nHow: y\nNext: none";

test("a closeout the tracker escaped gives no error and no repost over three ticks", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, "linear.key"), "k\n");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: "/repo/p", connection: "c" } },
      linear: { key_file: join(home, "linear.key") },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  fake.put("A-1", "In Review", "Add the thing", "## Goal\n\nMake it work.\n");
  fake.comments.push({ id: "A-1", body: RETURNED });
  const { factory } = fakeFactory({ c: fake });
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(CardId.parse("A-1"), COMMIT);
  store.recordPmvVerdict(
    {
      card_id: CardId.parse("A-1"),
      commit_sha: COMMIT,
      verdict: "PASS",
      criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
    },
    { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
  );
  expect(store.claimCloseout("A-1", "c", POSTED)).toBe("claimed");
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  let errText = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      errText += t;
    },
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  for (let i = 0; i < 3; i++) {
    const code = await main(["tick"], deps);
    expect([code, errText, store.eventsOfKind("tick.error").map((e) => e.data)]).toEqual([
      0,
      "",
      [],
    ]);
    expect(errText).toBe("");
  }
  expect(store.eventsOfKind("tick.error")).toEqual([]);
  expect(fake.calls.filter((c) => c.op === "comment")).toEqual([]);
  expect(store.eventsOfKind("card.finished")).toHaveLength(1);
  expect(fake.cards.get("A-1")?.state.name).toBe("Done");
});
