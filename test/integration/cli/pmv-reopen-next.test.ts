import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "c".repeat(40);
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };
const NEXT = "devd starts the next verifier by itself in a later pass";

test("a reopen says what devd does next, and a second one before a verifier starts writes nothing", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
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
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const store = (() => {
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_800_000_000_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  })();
  const card = CardId.parse("A-1");
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  store.recordLanding(card, COMMIT);
  store.recordPmvVerdict(
    {
      card_id: card,
      commit_sha: COMMIT,
      verdict: "CANNOT_JUDGE",
      criteria: JSON.stringify([{ n: 1, verdict: "FAIL", evidence: "no key" }]),
    },
    USAGE,
  );
  const reopens = () => store.cardEventsOfKind("A-1", "verify.reopened").length;
  const run = async () => {
    const res = await exec({
      cmd: process.execPath,
      args: [
        join(REPO_ROOT, "src/cli/main.ts"),
        ...["pmv", "reopen", "--card", "A-1", "--reason", "again"],
      ],
      purpose: "test: pmv reopen says what happens next",
      // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires, so it does not decide the result.
      timeoutMs: 5_000,
      env: childEnv(home),
    });
    return { code: res.exitCode, out: res.stdout, err: res.stderr };
  };

  const first = await run();
  expect(first.code).toBe(0);
  expect(first.out).toContain(NEXT);
  expect(first.out).not.toContain("already reopened");
  expect(reopens()).toBe(1);

  const second = await run();
  expect(second.code).toBe(0);
  expect(second.out).toContain("already reopened");
  expect(second.out).toContain(NEXT);
  expect(reopens()).toBe(1);

  store.appendEvent("verify.started", { card: "A-1", commit: COMMIT, round: 1, session: "v-1" });
  const third = await run();
  expect(third.code).toBe(0);
  expect(third.out).not.toContain("already reopened");
  expect(third.out).toContain(NEXT);
  expect(reopens()).toBe(2);
  store.close();
});
