/**
 * Every reader of "the current text has a passed spec review" reads the stored `card_state` and
 * nothing else. This file lists the answers of all readers for each of the three states, and
 * checks the source of the files that used to compute the answer again.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { admit } from "../../../src/sessions/admit.ts";
import * as finish from "../../../src/tick/finish.ts";
import * as parkSrc from "../../../src/tick/park.ts";
import * as tlWakeSrc from "../../../src/tick/tl-wake.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import * as tlWake from "../../helpers/tl-wake-world.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";
import * as landed from "../../helpers/verify-landed-world.ts";

beforeEach(() => {
  expect(typeof Store.prototype.cardState).toBe("function");
  expect(typeof finish.specPassed).toBe("function");
  expect(typeof tlWakeSrc.specFailedNow).toBe("function");
});

const TEXT = "## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

type Place = "ready/queued" | "draft/unreviewed" | "draft/spec-failed";

/** Puts the card `A-1` in the place, by the writers the product has: a save and a verdict. */
function putIn(store: Store, place: Place, text = TEXT): void {
  store.saveCardText({
    card_id: "A-1",
    connection: "c",
    title: "t",
    description: text,
    saved_at: 1,
  });
  const rev = store.cardState("A-1")?.text_rev ?? 0;
  const row = (verdict: "PASS" | "FAIL") =>
    store.addSpecReview({
      card_id: "A-1",
      round: store.specReviewsForCard("A-1").length + 1,
      verdict,
      reply: `VERDICT: ${verdict}\nstored`,
      draft_sha256: sha(text),
      draft: text,
    });
  if (place === "ready/queued") {
    row("PASS");
    store.applySpecVerdict("A-1", rev, "PASS");
  }
  if (place === "draft/spec-failed") {
    row("FAIL");
    store.applySpecVerdict("A-1", rev, "FAIL");
  }
}

function openStore(): Store {
  const res = Store.open(join(tempDir(), "d.db"), new FakeClock(1_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

/** `devd review spec <file> --card A-1`, with the draft equal to the stored text. */
async function reviewCli(place: Place) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, spec: { rounds: 3 } }),
  );
  const dir = checkoutDir();
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!store.ok) throw new Error(store.error.kind);
  putIn(store.value, place);
  store.value.close();
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: "VERDICT: PASS\nfresh", usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const path = join(dir, "draft.md");
  writeFileSync(path, TEXT);
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: () => {},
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
  const code = await main(["review", "spec", path, "--card", "A-1"], deps);
  return { code, err, prompts: reviewer.prompts.length };
}

const word = (yes: boolean, yesWord = "admitted", noWord = "refused") => (yes ? yesWord : noWord);

const PARK = {
  id: 1,
  card: "A-1",
  project: "p",
  reason: "r",
  by: "tl:p",
  until: null,
  check: "spec-review-passes",
  at: 1,
};

/** The answer of each reader to the card `A-1` in the place. */
async function answersFor(place: Place): Promise<Record<string, string>> {
  const store = openStore();
  putIn(store, place);
  const row = { role: "engineer", card_id: "A-1" } satisfies Parameters<typeof admit>[1];
  const answers: Record<string, string> = {
    spawn: word(admit("spawn", row, { store }) === null),
    resume: word(admit("resume", row, { store }) === null),
    "resume approval": word(store.specPassed("A-1")),
    "park check": word(parkSrc.parkCheckPasses(store, {}, PARK, TEXT)),
  };
  store.close();

  const tick = landed.world();
  putIn(tick.ctx.store, place);
  answers["start picker"] = word(finish.specPassed(tick.ctx, "A-1", undefined));

  const lead = tlWake.world();
  putIn(lead.store, place);
  answers["lead wake"] = word(!tlWakeSrc.specFailedNow(lead.ctx, null, "A-1"));

  const review = await reviewCli(place);
  answers["review spec"] = review.err.includes("refused spec-unchanged")
    ? "refused unchanged"
    : word(review.err.includes("spec-unchanged"), "printed stored pass", "ran the review");
  return answers;
}

describe("one answer in every reader, for each of the three states", () => {
  test("admission, the review, the start picker, the park check, the lead wake and the resume approval agree", async () => {
    const ready = await answersFor("ready/queued");
    const unreviewed = await answersFor("draft/unreviewed");
    const failed = await answersFor("draft/spec-failed");
    const pick = (answers: Record<string, string>, readers: string[]) =>
      readers.map((r) => answers[r]);
    const gate = ["spawn", "resume approval", "park check", "start picker"];
    expect(pick(ready, gate)).toEqual(gate.map(() => "admitted"));
    expect(pick(unreviewed, gate)).toEqual(gate.map(() => "refused"));
    expect(pick(failed, gate)).toEqual(gate.map(() => "refused"));
    // A resume starts no work: it is admitted whatever the review says.
    expect([ready, unreviewed, failed].map((a) => a.resume)).toEqual([
      "admitted",
      "admitted",
      "admitted",
    ]);
    // The lead wake holds back only a text with a failed review.
    expect([ready, unreviewed, failed].map((a) => a["lead wake"])).toEqual([
      "admitted",
      "admitted",
      "refused",
    ]);
    // The review prints the stored PASS, runs, or refuses as unchanged: never two refusals at once.
    expect([ready, unreviewed, failed].map((a) => a["review spec"])).toEqual([
      "printed stored pass",
      "ran the review",
      "refused unchanged",
    ]);
  });

  test("a PASS that an admission form accepted is ready in every reader; one that none accepted is not", async () => {
    const path = join(tempDir(), "d.db");
    const first = Store.open(path, new FakeClock(1_000));
    if (!first.ok) throw new Error(first.error.kind);
    first.value.close();
    // The previous version: no state table, and the review rows of that version.
    const old = new Database(path, { strict: true });
    old.run("DROP TABLE card_state");
    old.run("DROP TABLE state_log");
    old.run("PRAGMA user_version = 134");
    const give = (card: string, text: string, draft: string) => {
      old
        .query(
          "INSERT INTO card_texts (card_id, connection, title, description, saved_at) VALUES ($card, 'c', 't', $text, 1)",
        )
        .run({ card, text });
      old
        .query(
          `INSERT INTO spec_reviews (card_id, round, verdict, reply, draft_sha256, draft, at)
           VALUES ($card, 1, 'PASS', 'ok', $hash, $draft, 1)`,
        )
        .run({ card, hash: sha(draft), draft });
    };
    // Whitespace only: blank lines around a heading, and the final newline.
    give("N-1", "## Goal\n\nbody\n", "## Goal\nbody");
    // A changed word: no admission form accepts it.
    give("O-1", "## Goal\nbody two\n", "## Goal\nbody one\n");
    old.close();
    const reopened = Store.open(path, new FakeClock(1_000));
    if (!reopened.ok) throw new Error(reopened.error.kind);
    const store = reopened.value;
    const cases = new Map([
      ["N-1", true],
      ["O-1", false],
    ]);
    for (const [card, ready] of cases) {
      const row = { role: "engineer", card_id: card } satisfies Parameters<typeof admit>[1];
      const park = {
        id: 1,
        card,
        project: "p",
        reason: "r",
        by: "tl:p",
        until: null,
        check: "spec-review-passes",
        at: 1,
      };
      expect(store.cardState(card)?.substate).toBe(ready ? "queued" : "unreviewed");
      expect([
        admit("spawn", row, { store }) === null,
        store.specPassed(card),
        parkSrc.parkCheckPasses(store, {}, park, ""),
      ]).toEqual([ready, ready, ready]);
      expect(admit("resume", row, { store })).toBeNull();
    }
    store.close();
  });
});

describe("the lead wake trusts the stored state", () => {
  test("a spec-failed card is held back even when its newest review row is not a FAIL", () => {
    const lead = tlWake.world();
    putIn(lead.store, "draft/unreviewed");
    const rev = lead.store.cardState("A-1")?.text_rev ?? 0;
    // A split decision after an inconclusive review: the row says PASS, the stored state failed.
    lead.store.addSpecReview({
      card_id: "A-1",
      round: 1,
      verdict: "PASS",
      reply: "VERDICT: PASS\nold",
      draft_sha256: sha(TEXT),
      draft: TEXT,
    });
    lead.store.applySpecVerdict("A-1", rev, "FAIL");
    expect(lead.store.cardState("A-1")?.substate).toBe("spec-failed");
    expect(tlWakeSrc.specFailedNow(lead.ctx, null, "A-1")).toBe(true);
  });
});

/** The source files whose readers computed the answer again before the one stored state. */
const READERS = [
  "src/sessions/admit.ts",
  "src/cli/review-spec.ts",
  "src/tick/finish.ts",
  "src/tick/park.ts",
  "src/tick/tl-wake.ts",
  "src/tick/scope.ts",
  "src/cli/sessions.ts",
  "src/tick/card-rev.ts",
  "src/core/folds/card-revs.ts",
];

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
  });

describe("the source no longer computes the answer", () => {
  const source = (path: string) => readFileSync(path, "utf8");

  test("no reader compares a review draft or hash with a card text", () => {
    for (const path of READERS) {
      const text = source(path);
      expect(text).not.toMatch(/draft_sha256\s*[!=]==/);
      expect(text).not.toMatch(/[!=]==\s*[\w.]*draft_sha256/);
      expect(text).not.toMatch(/\.draft\s*[!=]==\s*(?!null\b)\S/);
      expect(text).not.toMatch(/[!=]==\s*[\w.]*\.draft\b(?!\s*[!=]==\s*null)/);
      for (const name of ["specPassedFor", "currentReviewFailed", "keepPass", "unchangedReview"])
        expect(text).not.toContain(name);
    }
  });

  test("normalizeSpecText is used only by the migration backfill", () => {
    const users = walk("src").filter((p) => source(p).includes("normalizeSpecText"));
    expect(users.sort()).toEqual(["src/core/card-state.ts", "src/core/spec-text.ts"]);
  });

  test("only the state module writes card_state and state_log", () => {
    const writers = walk("src").filter((p) =>
      /\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(card_state|state_log)\b/i.test(
        source(p),
      ),
    );
    expect(writers).toEqual(["src/core/card-state.ts"]);
  });
});
