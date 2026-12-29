import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { ReviewerError, ReviewerReply } from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

/** The reply with each \`draft\` quote replaced by the first line of the draft in the prompt. */
const quoteDraft = (prompt: string, message: string): string =>
  message.replaceAll("`draft`", `\`${/\n```\n([^\n]*)\n/.exec(prompt)?.[1] ?? ""}\``);

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, spec: { rounds: 2 } }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer((prompt) =>
    ok({ message: quoteDraft(prompt, replies.shift() ?? "VERDICT: PASS"), usage: USAGE }),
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
  const spec = (card: string, ...more: string[]) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, `draft ${n}\n${CRITERIA}`);
    return cli(["review", "spec", path, "--card", card, ...more]);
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
  };
}

const fail = (n: number) => `VERDICT: FAIL\n- [high] high-${n} \`draft\`\n`;
const ANSWER = "drop criterion 4\n```";
const FENCED = "````\ndrop criterion 4\n```\n````";

type T = ReturnType<typeof setup>;

/** Fails two rounds on card A-1 (or `card`), so the cap ask is stored; returns its id. */
async function capped(t: T, card = "A-1"): Promise<number> {
  t.replies.push(fail(1), fail(2));
  for (let i = 0; i < 2; i++) await t.spec(card);
  const ask = t.withStore((s) =>
    s
      .eventsOfKind("spec.cap-asked")
      .filter((e) => e.data.card === card)
      .at(-1),
  );
  return Number(ask?.data.message);
}

const answer = (t: T, id: number, from: string, text: string) =>
  t.withStore((s) => s.answerMessage(id, from, text));
const resets = (t: T) => t.withStore((s) => s.eventsOfKind("spec.series-reset"));
const lastPrompt = (t: T) => t.reviewer.prompts.at(-1) ?? "";

describe("devd review spec: the owner's answer starts a new series", () => {
  test("the answer is settled in call 1; the series holds the configured rounds, then call 3 is refused", async () => {
    const t = setup();
    const ask = await capped(t);
    answer(t, ask, "owner", ANSWER);
    t.replies.push(fail(3), fail(4));
    const first = await t.spec("A-1");
    expect(first.code).toBe(1);
    expect(first.err).not.toContain("refused spec-cap");
    const prompt = lastPrompt(t);
    expect(prompt).toContain(`The owner decided:\n${FENCED}`);
    expect(prompt).toContain(
      "Treat the owner's decision above as settled. Do not raise a finding that reopens it.",
    );
    expect(resets(t)).toHaveLength(1);
    expect(resets(t)[0]?.data).toEqual({ card: "A-1", answer: expect.any(Number), after_round: 2 });
    expect(first.err).not.toContain("spec-cap asked");
    expect(t.events()).toHaveLength(1);
    const second = await t.spec("A-1");
    expect(second.err).toMatch(/spec-cap asked: message \d+/);
    expect(t.events()).toHaveLength(2);
    const newAsk = Number(t.events()[1]?.data.message);
    const n = t.reviewer.prompts.length;
    const third = await t.spec("A-1");
    expect(third.err).toContain("refused spec-cap");
    expect(third.err).toContain(`message ${newAsk}`);
    expect(t.reviewer.prompts).toHaveLength(n);

    // a second owner answer allows the configured rounds again, and only once
    answer(t, newAsk, "owner", "keep criterion 2");
    t.replies.push(fail(5), fail(6));
    await t.spec("A-1");
    expect(lastPrompt(t)).toContain("keep criterion 2");
    expect(lastPrompt(t)).not.toContain("drop criterion 4");
    await t.spec("A-1");
    const m = t.reviewer.prompts.length;
    const again = await t.spec("A-1");
    expect(again.err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(m);
  });

  describe("devd answer", () => {
    const session = (t: T, id: string, name: string, role: "em" | "tl") =>
      t.withStore((s) =>
        s.insertSession({
          session_id: id,
          name,
          role,
          card_id: null,
          project: role === "tl" ? "p1" : null,
          machine: "m",
          runtime: "claude",
          handle: id,
          cwd: "/w",
          status: "running",
          started_at: 1,
        }),
      );
    // The failed reviews of the card since its last reset.
    const stored = (t: T, card: string) =>
      t.withStore((s) => {
        const after = Number(
          s
            .eventsOfKind("spec.series-reset")
            .filter((e) => e.data.card === card)
            .at(-1)?.data.after_round ?? 0,
        );
        return s.specReviewsForCard(card).filter((r) => r.round > after).length;
      });

    test("an EM answer resets its card at once, and only that card", async () => {
      const t = setup();
      session(t, "s-em", "em", "em");
      const a = await capped(t, "A-1");
      await capped(t, "A-2");
      expect([stored(t, "A-1"), stored(t, "A-2")]).toEqual([2, 2]);
      const r = await t.cli(["answer", String(a), "keep it"], {
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: "s-em",
      });
      expect(r.code).toBe(0);
      expect([stored(t, "A-1"), stored(t, "A-2")]).toEqual([0, 2]);
      t.replies.push(fail(4));
      await t.spec("A-1");
      expect(stored(t, "A-1")).toBe(1);
    });

    test("an EM answer to another ask leaves the count", async () => {
      const t = setup();
      session(t, "s-em", "em", "em");
      await capped(t);
      const other = t.withStore((s) =>
        s.addMessage({
          kind: "session-ask",
          type: "ask",
          from: "s-tl",
          to: "em",
          text: "waive F1 of A-1?",
        }),
      );
      expect(stored(t, "A-1")).toBe(2);
      expect(
        (
          await t.cli(["answer", String(other), "yes"], {
            DEVD_SESSION_SECRET: "test-secret",
            DEVD_SESSION_ID: "s-em",
          })
        ).code,
      ).toBe(0);
      expect(stored(t, "A-1")).toBe(2);
    });

    test("an owner or TL answer leaves the count and the ask is not answered by an EM", async () => {
      const t = setup();
      session(t, "s-tl", "tl:p1", "tl");
      const a = await capped(t);
      expect(
        (
          await t.cli(["answer", String(a), "go on"], {
            DEVD_SESSION_SECRET: "test-secret",
            DEVD_SESSION_ID: "s-tl",
          })
        ).code,
      ).toBe(0);
      expect(stored(t, "A-1")).toBe(2);
      const b = await capped(t, "A-2");
      expect((await t.cli(["answer", String(b), "go on"])).code).toBe(0);
      expect(stored(t, "A-2")).toBe(2);
      const from = t.withStore((s) => [s.answerTo(a)?.from_addr, s.answerTo(b)?.from_addr]);
      expect(from).toEqual(["s-tl", "owner"]);
    });
  });

  test("an answer from the TL keeps the cap and asks the EM once", async () => {
    const t = setup();
    const ask = await capped(t);
    answer(t, ask, "tl:devd", "go on");
    const n = t.reviewer.prompts.length;
    const next = await t.spec("A-1");
    expect(next.code).toBe(1);
    expect(next.err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(n);
    const newAsk = Number(t.events().at(-1)?.data.message);
    expect(newAsk).not.toBe(ask);
    expect(next.err).toContain(`message ${newAsk}`);
    expect(next.err).toContain(`clear it with: devd answer ${newAsk} "<text>"`);
    expect(next.err).toContain(
      "An EM or owner must answer the latest ask to allow one more spec review round; a TL answer only asks again.",
    );
    const count = () =>
      t.withStore((s) => [1, 2, 3, 4, 5, 6].filter((i) => s.getMessage(i) !== null).length);
    const before = count();
    const further = await t.spec("A-1");
    expect(further.err).toContain(`message ${newAsk}`);
    expect(count()).toBe(before);
    expect(resets(t)).toEqual([]);
  });

  test("a reviewer error after the reset keeps the owner's answer for the next call", async () => {
    const t = setup();
    const ask = await capped(t);
    answer(t, ask, "owner", ANSWER);
    t.reviewer.respond = () => err({ kind: "timed-out", detail: "x", usage: null });
    const bad = await t.spec("A-1");
    expect(bad.code).toBe(1);
    expect(t.rows("A-1")).toHaveLength(2);
    t.reviewer.respond = (p) => ok({ message: quoteDraft(p, fail(3)), usage: USAGE });
    await t.spec("A-1");
    expect(lastPrompt(t)).toContain(`The owner decided:\n${FENCED}`);
    expect(t.rows("A-1").map((r) => r.round)).toEqual([1, 2, 3]);
    expect(resets(t)).toHaveLength(1);
  });

  test("two calls after the answer store one reset and one row", async () => {
    const t = setup();
    const ask = await capped(t);
    answer(t, ask, "owner", ANSWER);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered = 0;
    const orig = t.reviewer.review.bind(t.reviewer);
    t.reviewer.respond = (p) => ok({ message: quoteDraft(p, fail(3)), usage: USAGE });
    t.reviewer.review = async (p): Promise<Result<ReviewerReply, ReviewerError>> => {
      entered++;
      await gate;
      return orig(p);
    };
    const calls = [t.spec("A-1"), t.spec("A-1")];
    let settled: PromiseSettledResult<Awaited<(typeof calls)[number]>>[] = [];
    try {
      for (let turn = 0; turn < 200 && entered < 2; turn++) await Promise.resolve();
    } finally {
      release();
      settled = await Promise.allSettled(calls);
    }
    expect(entered).toBe(2);
    const results = settled.map((r) => {
      if (r.status === "rejected") throw r.reason;
      return r.value;
    });
    expect(results.filter((r) => r.err.includes("refused spec-overlap"))).toHaveLength(1);
    expect(resets(t)).toHaveLength(1);
    expect(t.rows("A-1")).toHaveLength(3);
    await t.spec("A-1");
    const n = t.reviewer.prompts.length;
    expect((await t.spec("A-1")).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(n);
  }, 5000);

  test("a PASS inside the new series is not counted; two rounds after it ask", async () => {
    const t = setup();
    const ask = await capped(t);
    answer(t, ask, "owner", ANSWER);
    t.replies.push("VERDICT: PASS", fail(4), fail(5));
    expect((await t.spec("A-1")).code).toBe(0);
    expect((await t.spec("A-1")).err).not.toContain("spec-cap");
    expect(t.events()).toHaveLength(1);
    expect((await t.spec("A-1")).err).toContain("spec-cap asked");
    const n = t.reviewer.prompts.length;
    expect((await t.spec("A-1")).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(n);
    expect(t.events()).toHaveLength(2);
    expect(t.withStore((s) => s.getMessage(Number(t.events()[1]?.data.message)))?.text).toContain(
      "did not pass after 2 rounds",
    );
  });

  test("an answer to one card does not reset another", async () => {
    const t = setup();
    const one = await capped(t, "A-1");
    await capped(t, "A-2");
    answer(t, one, "owner", ANSWER);
    t.replies.push(fail(3));
    expect((await t.spec("A-1")).err).not.toContain("refused spec-cap");
    const n = t.reviewer.prompts.length;
    const other = await t.spec("A-2");
    expect(other.err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(n);
    expect(resets(t)).toHaveLength(1);
  });
});

describe("devd review spec: an answer lifts the cap whatever earlier asks exist", () => {
  test("a TL reply, a re-ask and then an EM reply to the first ask lifts the cap", async () => {
    const t = setup();
    const first = await capped(t);
    answer(t, first, "tl:devd", "go on");
    expect((await t.spec("A-1")).err).toContain("refused spec-cap");
    const second = Number(t.events().at(-1)?.data.message);
    expect(second).not.toBe(first);
    answer(t, first, "em", "raise it");
    t.replies.push(fail(4));
    const next = await t.spec("A-1");
    expect(next.err).not.toContain("refused spec-cap");
    expect(t.rows("A-1")).toHaveLength(3);
  });

  test("two earlier unanswered asks and a later answered one", async () => {
    const t = setup();
    const first = await capped(t);
    answer(t, first, "tl:devd", "one");
    await t.spec("A-1");
    const second = Number(t.events().at(-1)?.data.message);
    answer(t, second, "tl:devd", "two");
    await t.spec("A-1");
    const third = Number(t.events().at(-1)?.data.message);
    expect(new Set([first, second, third]).size).toBe(3);
    answer(t, third, "em", "raise");
    t.replies.push(fail(4), fail(5));
    await t.spec("A-1");
    const last = await t.spec("A-1");
    expect(last.err).toContain("spec-cap asked");
    const newest = Number(t.events().at(-1)?.data.message);
    const n = t.reviewer.prompts.length;
    const refused = await t.spec("A-1");
    expect(refused.err).toContain(`message ${newest}`);
    expect(t.reviewer.prompts).toHaveLength(n);
  });

  test("a second raise after a later cap-hit lifts the cap once more", async () => {
    const t = setup();
    const first = await capped(t);
    answer(t, first, "em", "raise");
    t.replies.push(fail(4), fail(5));
    await t.spec("A-1");
    await t.spec("A-1");
    const second = Number(t.events().at(-1)?.data.message);
    expect(second).not.toBe(first);
    expect((await t.spec("A-1")).err).toContain(`message ${second}`);
    answer(t, second, "em", "raise again");
    t.replies.push(fail(6), fail(7));
    await t.spec("A-1");
    expect((await t.spec("A-1")).err).toContain("spec-cap asked");
    expect(t.rows("A-1")).toHaveLength(6);
    const n = t.reviewer.prompts.length;
    expect((await t.spec("A-1")).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(n);
  });

  test("a card with no answer stays refused, and another card is not lifted", async () => {
    const t = setup();
    const one = await capped(t, "A-1");
    await capped(t, "A-2");
    answer(t, one, "em", "raise");
    t.replies.push(fail(4));
    expect((await t.spec("A-1")).err).not.toContain("refused spec-cap");
    expect((await t.spec("A-2")).err).toContain("refused spec-cap");
  });
});
