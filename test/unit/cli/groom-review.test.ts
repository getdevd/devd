import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { groomReview } from "../../../src/cli/review-spec.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BODY =
  "## What\nKeep it working.\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: works\n";

function world(rounds: number) {
  const home = tempDir();
  const clock = new FakeClock(1000);
  mkdirSync(join(home, ".devd"));
  const raw = {
    connections: {
      one: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "TEST_KEY",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r/o/r", connection: "one" } },
    spec: { rounds },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(raw));
  const config = Config.parse(raw);
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "backlog", name: "Backlog", type: "backlog" },
  ]);
  tracker.put("A-1", "Backlog", "Card", BODY);
  const { factory } = fakeFactory({ one: tracker });
  const verdicts: string[] = [];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: verdicts.shift() ?? "VERDICT: PASS", usage: null }),
  );
  const errors: string[] = [];
  const deps: CliDeps = {
    clock,
    env: { HOME: home, TEST_KEY: "test" },
    cwd: home,
    out: () => {},
    err: (s) => errors.push(s),
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    git: gitRunner,
    runner: () => {
      throw new Error("no session launch");
    },
    codeHost: () => {
      throw new Error("no shipping");
    },
    readStdin: async () => "",
  };
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error("cannot open test store");
  const store = opened.value;
  const review = () =>
    groomReview({
      card: LinearId.parse("A-1"),
      project: "p",
      config,
      home: join(home, ".devd"),
      shell: deps,
      store,
    });
  return { tracker, reviewer, verdicts, store, review, errors };
}

test("a card at its spec.rounds cap returns capped with no reviewer call and no message", async () => {
  const w = world(2);
  for (const round of [1, 2]) {
    w.store.addSpecReview({
      card_id: "A-1",
      round,
      verdict: "FAIL",
      reply: "VERDICT: FAIL\n- [high] x",
      draft_sha256: `s${round}`,
      draft: null,
    });
    seedSpecState(w.store, "A-1", "FAIL");
  }
  const result = await w.review();
  expect(result).toEqual({ kind: "capped" });
  expect(w.reviewer.prompts).toHaveLength(0);
  expect(w.store.eventsOfKind("spec.cap-asked")).toHaveLength(0);
  expect(w.store.eventsOfKind("spec.cap-noticed")).toHaveLength(0);
});

test("the round that reaches the cap sends no notice or ask of its own", async () => {
  const w = world(1);
  w.verdicts.push("VERDICT: FAIL\n- [high] the card is wrong");
  const result = await w.review();
  expect(result).toMatchObject({ kind: "FAIL", round: 1 });
  expect(w.store.eventsOfKind("spec.cap-asked")).toHaveLength(0);
  expect(w.store.eventsOfKind("spec.cap-noticed")).toHaveLength(0);
  expect(await w.review()).toEqual({ kind: "capped" });
});

test("a PASS returns the stored round and the sha of the reviewed text", async () => {
  const w = world(3);
  const result = await w.review();
  expect(result).toMatchObject({ kind: "PASS", round: 1 });
  expect(w.store.specReviewsForCard("A-1")).toHaveLength(1);
});
