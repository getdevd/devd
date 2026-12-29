import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { storeDraft } from "../../helpers/spec-draft.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const INTRO = "Earlier findings:";
const ASK =
  "This is a repeat review. Start with the VERDICT line. Check each earlier finding against this draft and any reasoned reply; do not repeat a resolved or dismissed finding unless this draft shows it came back or got worse. Do not pass the card automatically and do not invent findings to fill a quota. For each earlier finding that this draft does not fix, write one line '- [open E<n>] <the finding>'. Write nothing for a fixed one. Raise a new finding only when it blocks the build: a wrong claim about the code, a criterion a broken build can satisfy, or a contradiction inside the card. Write each one as '- [high] <problem and fix>' and quote, in backticks, a line that this draft added or changed (see the changed lines); a high finding with no such quote is lowered to low. Do not write a severity on an open line; it keeps its earlier one. Any other new point is advice: write it as '- [low] <text>'; it does not fail the card.";
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

function setup(rounds = 2) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, spec: { rounds } }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: replies.shift() ?? "VERDICT: PASS", usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let writeFile: CliDeps["writeFile"];
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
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
      writeFile,
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  const file = (name: string, text: string) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };
  const rows = (card: string) => {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(`store did not open: ${s.error.kind}`);
    try {
      return s.value.specReviewsForCard(card);
    } finally {
      s.value.close();
    }
  };
  const spec = (card: string, path: string, ...more: string[]) => {
    storeDraft(dbPath, card, path);
    return cli(["review", "spec", path, "--card", card, ...more]);
  };
  return {
    reviewer,
    replies,
    cli,
    file,
    rows,
    spec,
    dir,
    dbPath,
    setWriter: (w: CliDeps["writeFile"]) => {
      writeFile = w;
    },
  };
}

/** The draft a prompt quotes: the first fence, up to the earlier-review block or the end. */
function draftOf(prompt: string): string {
  const start = prompt.indexOf("\n\n```\n") + "\n\n```\n".length;
  const end = prompt.indexOf(`\n\n${INTRO}`);
  const body = prompt.slice(start, end === -1 ? undefined : end);
  return body.slice(0, body.lastIndexOf("```"));
}

describe("devd review spec: the stored review", () => {
  test("the first call stores round 1 and sends no earlier block", async () => {
    const t = setup();
    t.replies.push("VERDICT: PASS\nok");
    const d = `# card one\n${CRITERIA}`;
    const r = await t.spec("A-1", t.file("f", d));
    expect(r.code).toBe(0);
    expect(t.reviewer.prompts[0]).toContain(`\`\`\`\n${d}\`\`\``);
    expect(t.reviewer.prompts[0]).not.toContain(INTRO);
    const [row] = t.rows("A-1");
    expect(row).toMatchObject({
      round: 1,
      verdict: "PASS",
      reply: "VERDICT: PASS\nok",
      draft_sha256: sha(d),
    });
  });

  test("a missing or bad --card exits 2 with no prompt and no row", async () => {
    const t = setup();
    const f = t.file("f", `# c\n${CRITERIA}`);
    expect((await t.cli(["review", "spec", f])).code).toBe(2);
    expect((await t.spec("not-a-card", f)).code).toBe(2);
    expect(t.reviewer.prompts).toEqual([]);
    expect(t.rows("not-a-card")).toEqual([]);
  });

  test("a later call holds the latest reply, after the intro and the ask", async () => {
    const t = setup();
    t.replies.push("VERDICT: FAIL\nfirst", "VERDICT: FAIL\n- [high] second `d2`");
    expect((await t.spec("A-1", t.file("a", `d1\n${CRITERIA}`))).code).toBe(1);
    expect(t.rows("A-1")[0]?.verdict).toBe("FAIL");
    await t.spec("A-1", t.file("b", `d2\n${CRITERIA}`));
    expect(t.reviewer.prompts[1]).toContain(
      `\`\`\`\nd2\n${CRITERIA}\`\`\`\n\n${INTRO}\nE1. VERDICT: FAIL\nfirst\n\nChanged lines since the earlier review:\n\`\`\`\n+ d2\n- d1\n\`\`\`\n\n${ASK}`,
    );
    expect(t.rows("A-1").map((r) => r.round)).toEqual([1, 2]);
    expect(t.reviewer.prompts.map(draftOf)).toEqual([`d1\n${CRITERIA}`, `d2\n${CRITERIA}`]);
  });

  test("a PASS is not counted by the cap; the next call still gets its reply", async () => {
    const t = setup();
    t.replies.push("VERDICT: PASS\nok", "VERDICT: FAIL\n- [high] later `d2`");
    expect((await t.spec("A-1", t.file("a", `d1\n${CRITERIA}`))).code).toBe(0);
    expect((await t.spec("A-1", t.file("b", `d2\n${CRITERIA}`))).code).toBe(1);
    expect(t.reviewer.prompts[1]).toContain("Earlier findings:\nE1. VERDICT: PASS\nok\n\n");
    expect(t.rows("A-1").map((r) => r.round)).toEqual([1, 2]);
    const third = await t.spec("A-1", t.file("c", `d3\n${CRITERIA}`));
    expect(third.err).not.toContain("spec-cap");
    expect(t.reviewer.prompts).toHaveLength(3);
    expect(t.rows("A-1").map((r) => r.round)).toEqual([1, 2, 3]);
  });
});

describe("devd review spec: an unchanged draft", () => {
  test("after a FAIL is refused with no prompt, no row and the --out file kept", async () => {
    const t = setup();
    t.replies.push("VERDICT: FAIL\nx");
    const f = t.file("f", `same\n${CRITERIA}`);
    const o = t.file("o", "earlier text");
    await t.spec("A-1", f);
    const r = await t.spec("A-1", f, "--out", o);
    expect(r.code).toBe(1);
    expect(r.err).toContain("refused spec-unchanged: A-1 was not changed since the last review");
    expect(t.reviewer.prompts).toHaveLength(1);
    expect(t.rows("A-1")).toHaveLength(1);
    expect(readFileSync(o, "utf8")).toBe("earlier text");
  });

  test("a retry after FAIL then NONE includes the earlier finding and preserves a new FAIL", async () => {
    const t = setup(3);
    t.replies.push(
      "VERDICT: FAIL\n- [high] The original requirement is missing.",
      "no verdict",
      "VERDICT: FAIL\n- [high] Another requirement is missing.",
    );
    const original = t.file("original", `draft one\n${CRITERIA}`);
    const revised = t.file("revised", `draft two\n${CRITERIA}`);
    expect((await t.spec("A-1", original)).code).toBe(1);
    expect((await t.spec("A-1", revised)).code).toBe(1);
    expect(t.rows("A-1").map((row) => row.verdict)).toEqual(["FAIL", "NONE"]);
    expect(t.reviewer.prompts).toHaveLength(2);
    const retry = await t.spec("A-1", revised);
    expect(t.reviewer.prompts[2]).toContain("E1. The original requirement is missing.");
    expect(t.reviewer.prompts[2]).toContain("+ draft two\n- draft one");
    expect(retry.code).toBe(1);
    expect(t.rows("A-1").map((row) => row.verdict)).toEqual(["FAIL", "NONE", "FAIL"]);
    expect(t.rows("A-1")[2]?.reply).toContain("- [high] Another requirement is missing.");
    expect((await t.spec("A-1", revised)).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(3);
  });

  test("a FAIL after NONE remains a FAIL on an unchanged draft", async () => {
    const t = setup();
    t.replies.push("no verdict", "VERDICT: FAIL\n- [high] Missing required result.");
    const f = t.file("f", `same\n${CRITERIA}`);
    expect((await t.spec("A-1", f)).code).toBe(1);
    const retry = await t.spec("A-1", f);
    expect(retry.code).toBe(1);
    expect(t.rows("A-1").map((row) => row.verdict)).toEqual(["NONE", "FAIL"]);
    expect(t.rows("A-1")[1]?.reply).toContain("- [high] Missing required result.");
  });

  test("a reply with no verdict is stored as NONE and the same draft can be retried", async () => {
    const t = setup();
    t.replies.push("no verdict", "VERDICT: PASS");
    const f = t.file("f", `same\n${CRITERIA}`);
    expect((await t.spec("A-1", f)).code).toBe(1);
    expect(t.rows("A-1")[0]?.verdict).toBe("NONE");
    const r = await t.spec("A-1", f);
    expect(r.code).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(2);
    expect(t.rows("A-1").map((row) => row.verdict)).toEqual(["NONE", "PASS"]);
    const again = await t.spec("A-1", f);
    expect(again.err).toContain("spec-unchanged");
    expect(t.reviewer.prompts).toHaveLength(2);
  });
});

describe("devd review spec: failures and overlap", () => {
  test("a reviewer error stores nothing and the next call uses that round", async () => {
    const t = setup();
    t.reviewer.respond = () => err({ kind: "timed-out", detail: "x", usage: null });
    const f = t.file("f", `d\n${CRITERIA}`);
    expect((await t.spec("A-1", f)).code).toBe(1);
    expect(t.rows("A-1")).toEqual([]);
    t.reviewer.respond = () => ok({ message: "VERDICT: PASS", usage: USAGE });
    await t.spec("A-1", f);
    expect(t.rows("A-1").map((r) => r.round)).toEqual([1]);
  });

  test("two calls at once store one row; the other is refused and prints its reply", async () => {
    const t = setup();
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let started = 0;
    t.reviewer.review = async (prompt) => {
      t.reviewer.prompts.push(prompt);
      started++;
      if (started === 2) release();
      await gate;
      return ok({
        message: "VERDICT: PASS",
        usage: USAGE,
        structured: {
          verdict: "PASS",
          review_text: "VERDICT: PASS",
          untagged_slow_criteria: [],
          real_run_criteria: [1],
          long_wait_criteria: [],
        },
      });
    };
    const a = t.spec("A-1", t.file("a", `da\n${CRITERIA}`));
    const b = t.spec("A-1", t.file("b", `db\n${CRITERIA}`));
    // The gate opens when the second review starts. The test's own 5 s deadline ends a hang.
    const results = await Promise.all([a, b]).finally(() => release());
    expect(t.reviewer.prompts.map(draftOf).sort()).toEqual([`da\n${CRITERIA}`, `db\n${CRITERIA}`]);
    expect(t.rows("A-1")).toHaveLength(1);
    const refused = results.filter((r) => r.err.includes("refused spec-overlap"));
    expect(refused).toHaveLength(1);
    expect(refused[0]?.code).toBe(1);
    expect(refused[0]?.out).toBe("VERDICT: PASS");
  }, 5000);

  test("a failed --out write keeps the row, stored before the write", async () => {
    const t = setup();
    t.replies.push("VERDICT: PASS\nok");
    const f = t.file("f", `d\n${CRITERIA}`);
    const o = join(t.dir, "o");
    let seen = -1;
    t.setWriter((path, text) => {
      if (text === "") return;
      seen = t.rows("A-1").length;
      throw new Error(`no ${path}`);
    });
    const r = await t.spec("A-1", f, "--out", o);
    expect(r.code).toBe(1);
    expect(seen).toBe(1);
    expect(t.rows("A-1")).toHaveLength(1);
  });
});

describe("devd review spec: the store", () => {
  test("a database before review-call metadata migrates to the current spec_reviews schema", () => {
    const t = setup();
    const db = new Database(t.dbPath, { create: true, strict: true });
    const beforeReviewCallMetadata = 96;
    for (const m of MIGRATIONS.filter((m) => m.version <= beforeReviewCallMetadata)) db.run(m.sql);
    db.run(`PRAGMA user_version = ${beforeReviewCallMetadata}`);
    db.close();
    const opened = Store.open(t.dbPath, new FakeClock(1));
    expect(opened.ok).toBe(true);
    if (opened.ok) opened.value.close();
    // Read-write: a read-only handle on a WAL database cannot open it on macOS once the
    // store has closed and removed its -wal and -shm files.
    const check = new Database(t.dbPath, { strict: true });
    const cols = check
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('spec_reviews')")
      .all();
    check.close();
    expect(cols.map((c) => c.name)).toEqual([
      "card_id",
      "round",
      "verdict",
      "reply",
      "draft_sha256",
      "at",
      "draft",
      "review_tool",
      "review_model",
      "review_model_version",
      "review_input_tokens",
      "review_output_tokens",
      "design_sha256",
      "design_updated_at",
    ]);
  });

  test("two cards keep their own history across reopened stores", async () => {
    const t = setup();
    t.replies.push(
      "VERDICT: FAIL\na1",
      "VERDICT: FAIL\nb1",
      "VERDICT: FAIL\na2",
      "VERDICT: FAIL\nb2",
    );
    await t.spec("A-1", t.file("a1", `x1\n${CRITERIA}`));
    await t.spec("A-2", t.file("b1", `y1\n${CRITERIA}`));
    await t.spec("A-1", t.file("a2", `x2\n${CRITERIA}`));
    await t.spec("A-2", t.file("b2", `y2\n${CRITERIA}`));
    expect(t.reviewer.prompts.map(draftOf)).toEqual(
      ["x1\n", "y1\n", "x2\n", "y2\n"].map((d) => d + CRITERIA),
    );
    expect(t.reviewer.prompts[2] ?? "").toContain("a1");
    expect(t.reviewer.prompts[2] ?? "").not.toContain("b1");
    expect(t.reviewer.prompts[3] ?? "").toContain("b1");
    expect(t.reviewer.prompts[3] ?? "").not.toContain("a1");
    expect(t.rows("A-1").map((r) => r.round)).toEqual([1, 2]);
    expect(t.rows("A-2").map((r) => r.round)).toEqual([1, 2]);
  });
});
