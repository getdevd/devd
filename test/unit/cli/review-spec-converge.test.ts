import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { LATEST_SCHEMA_VERSION, MIGRATIONS, Store } from "../../../src/core/store.ts";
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
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: replies.shift() ?? "VERDICT: PASS", usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, ...env },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  let n = 0;
  const spec = (card: string, draft: string, whole = false) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, whole ? draft : draft + CRITERIA);
    return cli(["review", "spec", path, "--card", card]);
  };
  function withStore<T>(f: (s: Store) => T): T {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  }
  const events = () => withStore((s) => s.eventsOfKind("spec.cap-asked"));
  const rows = (card: string) => withStore((s) => s.specReviewsForCard(card));
  return {
    reviewer,
    replies,
    cli,
    spec,
    withStore,
    events,
    rows,
    dbPath,
  };
}

const CONVERGE = "spec-converge:";
const lastPrompt = (t: T) => t.reviewer.prompts.at(-1) ?? "";
type T = ReturnType<typeof setup>;

/** A first review of A-1 that fails with a high and a low finding. */
async function firstFail(t: T) {
  t.replies.push("VERDICT: FAIL\n- [high] claim X is wrong\n- [low] style");
  await t.spec("A-1", "a\nb\nc\n");
}

/** Files a follow-up as A-1, so the card gets 3 rounds. */
function allowThree(t: ReturnType<typeof setup>) {
  t.withStore((s) => {
    const id = s.addFollowup("c", "A-9", "later");
    const claim = s.claimFollowup("c", id, false);
    if (!claim.ok) throw new Error("claim");
    s.finishFiling("c", id, claim.token, "A-1");
  });
}

describe("devd review spec: repeat reviews converge", () => {
  test("a repeat prompt numbers the findings and lists the changed lines", async () => {
    const t = setup();
    await firstFail(t);
    expect(t.rows("A-1")[0]?.draft).toBe(`a\nb\nc\n${CRITERIA}`);
    t.replies.push("VERDICT: PASS");
    await t.spec("A-1", "a\nB\nc\nd\n");
    const p = lastPrompt(t);
    expect(p).toContain("E1. claim X is wrong\nE2. style");
    const block = p.slice(p.indexOf("Changed lines since the earlier review:"));
    expect(block.indexOf("+ B")).toBeGreaterThan(0);
    expect(block.indexOf("+ d")).toBeGreaterThan(block.indexOf("+ B"));
    expect(block.indexOf("- b")).toBeGreaterThan(block.indexOf("+ d"));
    expect(p).toContain("This is a repeat review. Start with the VERDICT line.");
    expect(p).not.toContain("The earlier review of this card said:");
  });

  test("the stored verdict follows the tagged lines", async () => {
    const cases: [string, "PASS" | "FAIL", boolean][] = [
      ["VERDICT: FAIL\n- [low] wording", "PASS", true],
      ["VERDICT: PASS\n- [open E1] claim X is wrong", "FAIL", true],
      ["VERDICT: FAIL\n- [high] criterion 2 passes on a broken build `B`", "FAIL", false],
      ["VERDICT: FAIL\nthe criteria are vague", "FAIL", false],
      ["VERDICT: FAIL\n  - [low] indented wording", "FAIL", false],
      ["VERDICT: FAIL\n- [low] wording\n- untagged", "FAIL", false],
      ["VERDICT: PASS\n  - [high] indented blocker", "PASS", false],
    ];
    for (const [reply, stored, noted] of cases) {
      const t = setup();
      await firstFail(t);
      t.replies.push(reply);
      const r = await t.spec("A-1", "a\nB\nc\nd\n");
      expect(t.rows("A-1")[1]?.verdict).toBe(stored);
      expect(r.code).toBe(stored === "PASS" ? 0 : 1);
      const said = reply.startsWith("VERDICT: PASS") ? "PASS" : "FAIL";
      if (noted) expect(r.err).toContain(`${CONVERGE} stored ${stored}; the reply said ${said}`);
      else expect(r.err).not.toContain(CONVERGE);
      const shown = reply.replace("[open E1] ", "[open E1] [high] ");
      expect(r.out).toBe(
        noted ? `VERDICT: ${stored} (stored result)\nReviewer reply (advisory):\n${shown}` : shown,
      );
    }
  });

  test("a third review numbers the second reply only; no tagged line gives one cut finding", async () => {
    const t = setup();
    allowThree(t);
    await firstFail(t);
    t.replies.push("VERDICT: FAIL\n- [open E1] claim X is wrong\n- [high] new blocker");
    await t.spec("A-1", "a\nB\n");
    await t.spec("A-1", "a\nC\n");
    const p = lastPrompt(t);
    expect(p).toContain("Earlier findings:\nE1. claim X is wrong\nE2. new blocker\n\n");
    expect(p).not.toContain("style");
    const u = setup();
    const reply = `VERDICT: FAIL\nnot good\n${"x".repeat(2000)}`;
    u.replies.push(reply);
    await u.spec("A-1", "a\n");
    await u.spec("A-1", "b\n");
    const q = lastPrompt(u);
    expect(q).toContain(`Earlier findings:\nE1. ${reply.slice(0, 1500)}\n\n`);
    expect(q).not.toContain(reply.slice(0, 1501));
  });

  test("after a converged PASS the next review is still a repeat", async () => {
    const t = setup();
    allowThree(t);
    await firstFail(t);
    t.replies.push("VERDICT: PASS\n- [low] wording");
    await t.spec("A-1", "a\nB\n");
    expect(t.rows("A-1")[1]?.verdict).toBe("PASS");
    t.replies.push("VERDICT: PASS\n- [low] again");
    const r = await t.spec("A-1", "a\nC\n");
    expect(lastPrompt(t)).toContain("Earlier findings:\nE1. wording\n\n");
    expect(lastPrompt(t)).toContain("This is a repeat review.");
    expect(t.rows("A-1")[2]?.verdict).toBe("PASS");
    expect(r.code).toBe(0);
  });

  test("a series reset keeps the earlier findings, the owner and the changed lines", async () => {
    const t = setup();
    allowThree(t);
    t.replies.push(
      "VERDICT: FAIL\n- [high] high-1",
      "VERDICT: FAIL\n- [high] high-2 `three`",
      "VERDICT: FAIL\n- [high] high-3 `four`",
    );
    await t.spec("A-1", "one\ntwo\n");
    await t.spec("A-1", "one\nthree\n");
    await t.spec("A-1", "one\nfour\n");
    const ask = t.withStore((s) => s.eventsOfKind("spec.cap-asked").at(-1));
    t.withStore((s) => s.answerMessage(Number(ask?.data.message), "owner", "drop criterion 4"));
    t.replies.push("VERDICT: FAIL\n- [high] high-4 `five`");
    await t.spec("A-1", "one\nfive\n");
    const p = lastPrompt(t);
    expect(p).toContain("Earlier findings:\nE1. high-3 `four`\n\n");
    expect(p).toContain("+ five\n- four");
    expect(p).toContain("The owner decided:\n```\ndrop criterion 4\n```");
    expect(p).toContain("Treat the owner's decision above as settled.");
  });

  test("a row from schema 38 has no draft and the repeat says so", async () => {
    const t = setup();
    const db = new Database(t.dbPath, { create: true, strict: true });
    for (const m of MIGRATIONS.filter((m) => m.version < 39)) db.run(m.sql);
    db.run("PRAGMA user_version = 38");
    db.run(
      "INSERT INTO spec_reviews (card_id, round, verdict, reply, draft_sha256, at) VALUES ('A-1', 1, 'FAIL', 'VERDICT: FAIL\n- [high] old', 'x', 1)",
    );
    db.close();
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(39);
    expect(t.rows("A-1")[0]?.draft).toBeNull();
    t.replies.push("VERDICT: PASS");
    await t.spec("A-1", "new\n");
    expect(lastPrompt(t)).toContain("E1. old");
    expect(lastPrompt(t)).toContain("the earlier draft was not stored");
  });
});

test("phase conflict remains high on a repeat review even when reviewer passes", async () => {
  const t = setup();
  const draft = `## Open decisions

none

## Acceptance criteria
C1 | kind: unit | assert: covers: 8 exercise the public function.
C2 | kind: pre-merge | tools: installed-release | assert: After release, check the installed version.`;
  t.replies.push("VERDICT: PASS", "VERDICT: PASS");
  const first = await t.spec("A-1", draft, true);
  const second = await t.spec("A-1", `${draft}\n\n## Notes\n\nAdditional context.`, true);
  for (const r of [first, second]) {
    expect(r.code).toBe(1);
    expect(`${r.out} ${r.err}`).toContain(
      "[high] FAIL: criterion 2 is tagged [pre-merge] but needs installed",
    );
    expect(r.out).toContain("phases that have them: post-deploy, e2e");
  }
  expect(t.rows("A-1").map((r) => r.verdict)).toEqual(["FAIL", "FAIL"]);
  expect(lastPrompt(t)).toContain("This is a repeat review");
});
