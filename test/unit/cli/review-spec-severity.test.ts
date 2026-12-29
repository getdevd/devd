import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: replies.shift() ?? "VERDICT: PASS", usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let n = 0;
  async function spec(draft: string) {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, draft + CRITERIA);
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never starts a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never ships");
      },
      readStdin: async () => "",
    };
    return main(["review", "spec", path, "--card", "A-1"], deps);
  }
  const rows = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.specReviewsForCard("A-1");
    } finally {
      s.value.close();
    }
  };
  /** Files a follow-up as A-1, so the card gets 3 rounds. */
  const allowThree = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      const id = s.value.addFollowup("c", "A-9", "later");
      const claim = s.value.claimFollowup("c", id, false);
      if (!claim.ok) throw new Error("claim");
      s.value.finishFiling("c", id, claim.token, "A-1");
    } finally {
      s.value.close();
    }
  };
  return { replies, spec, rows, allowThree };
}

const FIRST = "VERDICT: FAIL\n- [medium] m\n- [high] h\n- [low] l";

test("a carried finding keeps its first severity and a failing verdict blocks", async () => {
  const t = setup();
  t.replies.push(FIRST, "VERDICT: FAIL\n- [open E1] [high] m");
  await t.spec("a\nb\n");
  expect(await t.spec("a\nc\n")).toBe(1);
  expect(t.rows()[1]?.reply).toContain("- [open E1] [medium] m");
  expect(t.rows()[1]?.verdict).toBe("FAIL");
  const u = setup();
  u.replies.push(FIRST, "VERDICT: PASS\n- [open E2] h\n- [open E3] l");
  await u.spec("a\nb\n");
  expect(await u.spec("a\nc\n")).toBe(1);
  expect(u.rows()[1]?.reply).toContain("- [open E2] [high] h\n- [open E3] [low] l");
});

test("a new high needs a quote of an added line, else it is low and stays low", async () => {
  const t = setup();
  t.replies.push(
    FIRST,
    "VERDICT: PASS\n- [high] bad `new line`",
    "VERDICT: FAIL\n- [open E1] bad `new line`",
  );
  await t.spec("old\ngone\nkeep\n");
  expect(await t.spec("old\nkeep\nnew line\n")).toBe(1);
  expect(t.rows()[1]?.reply).toContain("- [high] bad `new line`");
  const u = setup();
  u.allowThree();
  u.replies.push(
    FIRST,
    "VERDICT: FAIL\n- [high] a `gone`\n- [high] b `keep`\n- [high] c no quote\n- [high] d `new line`",
    "VERDICT: FAIL\n- [open E1] a",
  );
  await u.spec("old\ngone\nkeep\n");
  expect(await u.spec("old\nkeep\nnew line\n")).toBe(1);
  expect(u.rows()[1]?.reply).toBe(
    "VERDICT: FAIL\n- [low] a `gone`\n- [low] b `keep`\n- [low] c no quote\n- [high] d `new line`",
  );
  expect(await u.spec("old\nkeep\nother\n")).toBe(0);
  expect(u.rows()[2]?.reply).toContain("- [open E1] [low] a");
});

test("round 1 highs still block", async () => {
  const t = setup();
  t.replies.push("VERDICT: PASS\n- [high] h");
  await t.spec("a\n");
  expect(t.rows()[0]?.verdict).toBe("FAIL");
  const u = setup();
  u.replies.push("VERDICT: FAIL\n- [high] h");
  expect(await u.spec("a\n")).toBe(1);
});

test("a quote must be a whole added line, and a repeated line counts as added", async () => {
  const t = setup();
  t.replies.push(FIRST, "VERDICT: FAIL\n- [high] a `keep`\n- [high] b `dup`\n- [high] c `gone`");
  await t.spec("old\nkeep line\ngone line\ndup\n");
  expect(await t.spec("old\nkeep line\ngone\ndup\ndup\n")).toBe(1);
  expect(t.rows()[1]?.reply).toBe(
    "VERDICT: FAIL\n- [low] a `keep`\n- [high] b `dup`\n- [high] c `gone`",
  );
  const u = setup();
  u.replies.push(FIRST, "VERDICT: FAIL\n- [high] c `gone`");
  await u.spec("old\ngone line\n");
  expect(await u.spec("old\nnew gone line\n")).toBe(0);
  expect(u.rows()[1]?.reply).toBe("VERDICT: FAIL\n- [low] c `gone`");
});

test("a repeat reply with a failing verdict does not pass", async () => {
  const t = setup();
  t.replies.push(FIRST, "VERDICT: FAIL");
  await t.spec("a\n");
  expect(await t.spec("b\n")).toBe(1);
  expect(t.rows()[1]?.verdict).toBe("FAIL");
});

test("a repeat FAIL with only low lines passes; empty, untagged or blocking stays FAIL", async () => {
  const cases: [string, string, string][] = [
    ["VERDICT: FAIL\n- [low] one\n- [low] two", "PASS", "low only"],
    ["VERDICT: FAIL", "FAIL", "empty"],
    ["VERDICT: FAIL\n- no tag", "FAIL", "untagged"],
    ["VERDICT: FAIL\n- [low] one\n- no tag", "FAIL", "low plus untagged"],
    ["VERDICT: PASS\n- [low] one", "PASS", "pass low"],
    ["VERDICT: FAIL\n- [low] one\n- [medium] two", "FAIL", "low plus medium"],
    ["VERDICT: FAIL\n- [open E3] [low] m", "PASS", "open low only"],
    ["VERDICT: FAIL\n- [low] one\n- [open E3] [low] m", "PASS", "low plus open low"],
    ["VERDICT: FAIL\n- [high] h `b`", "FAIL", "high"],
    ["VERDICT: PASS\n- [high] h `b`", "FAIL", "pass with high"],
    ["VERDICT: FAIL\n- [open E2] [high] h", "FAIL", "open high"],
    ["VERDICT: PASS\n- [open E2] [high] h", "FAIL", "pass with open high"],
    ["no verdict here\n- [low] one", "NONE", "malformed"],
  ];
  for (const [reply, want, label] of cases) {
    const t = setup();
    t.replies.push(FIRST, reply);
    await t.spec("a\n");
    await t.spec("b\n");
    expect([label, t.rows()[1]?.verdict]).toEqual([label, want]);
  }
});

test("a repeat FAIL with one open low line, as in the role-text round 9 reply, passes", async () => {
  const t = setup();
  t.replies.push("VERDICT: FAIL\n- [low] wording", "VERDICT: FAIL\n- [open E1] [low] wording");
  await t.spec("a\n");
  expect(await t.spec("b\n")).toBe(0);
  expect(t.rows()[1]?.verdict).toBe("PASS");
});
