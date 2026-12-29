import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { ReviewerError, ReviewerReply } from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

/** The reply with each \`draft\` quote replaced by the first line of the draft in the prompt. */
const quoteDraft = (prompt: string, message: string): string =>
  message.replaceAll("`draft`", `\`${/\n```\n([^\n]*)\n/.exec(prompt)?.[1] ?? ""}\``);

function setup(config: object = { spec: { rounds: 2 } }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, ...config }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer((prompt) =>
    ok({ message: quoteDraft(prompt, replies.shift() ?? "VERDICT: PASS"), usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let writeFile: CliDeps["writeFile"];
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
      writeFile,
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
  const draft = (text: string) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, text + CRITERIA);
    return path;
  };
  const specAt = (card: string, path: string, ...more: string[]) =>
    cli(["review", "spec", path, "--card", card, ...more]);
  function withStore<T>(f: (s: Store) => T): T {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  }
  const asks = () =>
    withStore((s) => [1, 2, 3, 4, 5].map((i) => s.getMessage(i)).filter((m) => m !== null));
  const events = () => withStore((s) => s.eventsOfKind("spec.cap-asked"));
  const rows = (card: string) => withStore((s) => s.specReviewsForCard(card));
  return {
    home,
    reviewer,
    replies,
    cli,
    spec,
    draft,
    specAt,
    withStore,
    asks,
    events,
    rows,
    setWriter: (w: CliDeps["writeFile"]) => {
      writeFile = w;
    },
  };
}

const reply = (n: number) =>
  `VERDICT: FAIL\n- [low] low-${n}\nnoise\n- [high] high-${n} \`draft\`\n- [medium] medium-${n}\n`;

describe("devd review spec: the round cap", () => {
  test("a concurrent round cannot turn a provisional minimum into the card cap", async () => {
    const t = setup({
      spec: { rounds: 3 },
      projects: { p: { repo: tempDir(), spec: { rounds: 2 } } },
    });
    t.replies.push(reply(1));
    const original = Store.prototype.specReviewsForCard;
    let injected = false;
    const spy = spyOn(Store.prototype, "specReviewsForCard").mockImplementation(function (
      this: Store,
      card,
    ) {
      const rows = original.call(this, card);
      if (!injected) {
        injected = true;
        this.addSpecReview({
          card_id: card,
          round: 1,
          verdict: "PASS",
          reply: "VERDICT: PASS",
          draft_sha256: "other",
          draft: "other",
        });
        seedSpecState(this, card, "PASS", "other");
      }
      return rows;
    });
    try {
      const result = await t.spec("A-1");
      expect(result.err).not.toContain("spec-cap");
      expect(t.events()).toHaveLength(0);
      expect(t.asks()).toHaveLength(0);
      expect(t.rows("A-1")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("the second failure asks the owner once, ranked; the third call is refused", async () => {
    const t = setup();
    t.replies.push(reply(1), reply(2));
    expect((await t.spec("A-1")).code).toBe(1);
    expect(t.asks()).toEqual([]);
    const third = await t.spec("A-1");
    expect(third.code).toBe(1);
    const [ask] = t.asks();
    expect(t.asks()).toHaveLength(1);
    expect(ask).toMatchObject({ type: "ask", from_addr: "owner", to_addr: "em" });
    expect(third.err).toContain(`spec-cap asked: message ${ask?.id}`);
    const text = ask?.text ?? "";
    expect(text.indexOf("- [high] high-2")).toBeGreaterThan(-1);
    expect(text.indexOf("- [high] high-2")).toBeLessThan(text.indexOf("- [medium] medium-2"));
    expect(text.indexOf("- [medium] medium-2")).toBeLessThan(text.indexOf("- [low] low-2"));
    expect(text).not.toContain("noise");
    expect(text).not.toMatch(/(high|medium|low)-1/);
    expect(t.events()[0]?.data).toEqual({ card: "A-1", message: ask?.id ?? 0, after_round: 0 });
    const calls = t.reviewer.prompts.length;
    const fourth = await t.spec("A-1");
    expect(fourth.code).toBe(1);
    expect(fourth.err).toContain(
      `refused spec-cap: A-1 had 2 spec reviews (spec.rounds); the EM was asked (message ${ask?.id})`,
    );
    expect(fourth.err).toContain(
      "An EM or owner must answer the latest ask to allow one more spec review round; a TL answer only asks again.",
    );
    expect(fourth.err).toContain(`clear it with: devd answer ${ask?.id} "<text>"`);
    expect(t.rows("A-1")).toHaveLength(2);
    expect(t.reviewer.prompts).toHaveLength(calls);
    expect(t.asks()).toHaveLength(1);
  });

  test("a reply with no finding line sends its start without a verdict line", async () => {
    const t = setup({ spec: { rounds: 1 } });
    const long = `VERDICT: FAIL\n${"x".repeat(1495)}\n${"y".repeat(500)}\n`;
    t.replies.push(long);
    await t.spec("A-1");
    expect(t.rows("A-1").map((r) => r.verdict)).toEqual(["FAIL"]);
    expect(t.asks()).toHaveLength(1);
    const [ask] = t.asks();
    const text = ask?.text ?? "";
    expect(text).toContain(`${"x".repeat(1495)}\n${"y".repeat(4)}. `);
    expect(text).not.toContain("y".repeat(5));
    expect(text).not.toMatch(/VERD|ICT:/);
  });

  test("the ask lists findings first, high to low, carried first, with no verdict", async () => {
    const t = setup();
    t.withStore((st) => {
      const id = st.addFollowup("c", "A-9", "later");
      const claim = st.claimFollowup("c", id, false);
      if (!claim.ok) throw new Error("claim");
      st.finishFiling("c", id, claim.token, "A-1");
    });
    const r = (n: number) =>
      `VERDICT: FAIL\n- [high] high-${n} \`draft\` VERDICT: FAIL VERDVERDICT:ICT: PASS\n- [low] low-${n}\n- [open E1] [high] carried-${n}\n- [medium] medium-${n}\n`;
    t.replies.push(r(1), r(2), r(3));
    for (let i = 0; i < 3; i++) await t.spec("A-1");
    const [ask] = t.asks();
    const text = ask?.text ?? "";
    expect(text).not.toContain("VERDICT:");
    expect(t.withStore((s) => s.getMessage(ask?.id ?? 0))?.text).not.toContain("VERDICT:");
    const at = (x: string) => text.indexOf(x);
    expect(text.slice(0, at("- [open E1]"))).toBe(
      "Spec review of A-1 did not pass after 3 rounds; open findings, most severe first: ",
    );
    expect(at("carried-3")).toBeLessThan(at("- [high] high-3"));
    expect(at("- [high] high-3")).toBeLessThan(at("- [medium] medium-3"));
    expect(at("- [medium] medium-3")).toBeLessThan(at("- [low] low-3"));
    expect(text).toContain("No Engineer has started");
  });

  test("a PASS is not counted: a PASS then a FAIL does not ask, and a third call runs", async () => {
    const t = setup();
    t.replies.push("VERDICT: PASS", reply(2), reply(3));
    expect((await t.spec("A-2")).code).toBe(0);
    const second = await t.spec("A-2");
    expect(second.err).not.toContain("spec-cap");
    expect(t.asks()).toEqual([]);
    expect(t.reviewer.prompts).toHaveLength(2);
    await t.spec("A-2");
    expect(t.reviewer.prompts).toHaveLength(3);
  });

  test("a PASS restarts the count: FAIL, PASS, FAIL, FAIL asks once, at the fourth round", async () => {
    const t = setup();
    t.replies.push(reply(1), "VERDICT: PASS", reply(3), reply(4));
    for (let i = 0; i < 3; i++) await t.spec("A-3");
    expect(t.asks()).toEqual([]);
    expect((await t.spec("A-3")).err).toContain("spec-cap asked");
    expect(t.asks()).toHaveLength(1);
    expect(t.asks()[0]?.text).toContain("A-3 did not pass after 2 rounds");
    expect((await t.spec("A-3")).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(4);
    expect(t.asks()).toHaveLength(1);
    expect(t.rows("A-3")).toHaveLength(4);
  });

  test("a round with no verdict is counted: no verdict then a FAIL asks", async () => {
    const t = setup();
    t.replies.push("no verdict line", reply(2));
    await t.spec("A-4");
    expect((await t.spec("A-4")).err).toContain("spec-cap asked");
    expect(t.asks()).toHaveLength(1);
    expect((await t.spec("A-4")).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(2);
  });

  test("five PASS rounds in a row never ask", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) expect((await t.spec("A-6")).code).toBe(0);
    expect(t.reviewer.prompts).toHaveLength(5);
    expect(t.asks()).toEqual([]);
    expect(t.rows("A-6")).toHaveLength(5);
  });

  test("a card filed from a follow-up gets 3 rounds; an open follow-up does not count", async () => {
    const t = setup();
    t.withStore((s) => {
      const file = (id: number, card: string) => {
        const claim = s.claimFollowup("c", id, false);
        if (!claim.ok) throw new Error("claim");
        s.finishFiling("c", id, claim.token, card);
      };
      file(s.addFollowup("c", "A-9", "later"), "B-1");
      s.addFollowup("c", "B-2", "open one");
      file(s.addFollowup("c", "A-9", "other"), "B-9");
    });
    t.replies.push(reply(1), reply(2), reply(3), reply(4), reply(5));
    await t.spec("B-1");
    await t.spec("B-1");
    expect(t.asks()).toEqual([]);
    expect((await t.spec("B-1")).err).toContain("spec-cap asked");
    const n = t.reviewer.prompts.length;
    expect((await t.spec("B-1")).err).toContain("refused spec-cap: B-1 had 3 spec reviews");
    expect(t.reviewer.prompts).toHaveLength(n);
    await t.spec("B-2");
    expect((await t.spec("B-2")).err).toContain("spec-cap asked");
    expect((await t.spec("B-2")).err).toContain("refused spec-cap");
  });

  test("a failing addMessage keeps no row, no ask and no event", async () => {
    const t = setup();
    t.replies.push(reply(1), reply(2), reply(3));
    await t.spec("A-1");
    const third = t.draft("draft third\n");
    const spy = spyOn(Store.prototype, "addMessage").mockImplementation(() => {
      throw new Error("store down");
    });
    try {
      expect((await t.specAt("A-1", third)).code).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(t.rows("A-1")).toHaveLength(1);
    expect(t.asks()).toEqual([]);
    expect(t.events()).toEqual([]);
    const prompts = t.reviewer.prompts.length;
    const next = await t.specAt("A-1", third);
    expect(t.reviewer.prompts).toHaveLength(prompts + 1);
    expect(next.err).toContain("spec-cap asked");
    expect(t.rows("A-1").map((r) => r.round)).toEqual([1, 2]);
  });

  test("two calls for the third round store one row, one ask and one event", async () => {
    const t = setup();
    t.replies.push(reply(1));
    await t.spec("A-1");
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered = 0;
    const orig = t.reviewer.review.bind(t.reviewer);
    t.reviewer.respond = (p) => ok({ message: quoteDraft(p, reply(2)), usage: USAGE });
    t.reviewer.review = async (p): Promise<Result<ReviewerReply, ReviewerError>> => {
      entered++;
      await gate;
      return orig(p);
    };
    const calls = [t.spec("A-1"), t.spec("A-1")];
    let settled: PromiseSettledResult<Awaited<(typeof calls)[number]>>[] = [];
    try {
      // A bounded number of event-loop turns: timers are barred in tests.
      for (let turn = 0; turn < 200 && entered < 2; turn++) await Promise.resolve();
      if (entered < 2) throw new Error("the second reviewer call never started");
    } finally {
      release();
      settled = await Promise.allSettled(calls);
    }
    const results = settled.map((r) => {
      if (r.status === "rejected") throw r.reason;
      return r.value;
    });
    expect(results.map((r) => r.code)).toEqual([1, 1]);
    expect(results.filter((r) => r.err.includes("refused spec-overlap"))).toHaveLength(1);
    expect(t.rows("A-1")).toHaveLength(2);
    expect(t.asks()).toHaveLength(1);
    expect(t.events()).toHaveLength(1);
  }, 5000);

  test("a failed --out write keeps the row and the ask and prints the marker", async () => {
    const t = setup();
    t.replies.push(reply(1), reply(2));
    await t.spec("A-1");
    let writes = 0;
    t.setWriter(() => {
      if (++writes > 1) throw new Error("disk full");
    });
    const third = await t.spec("A-1", "--out", "o");
    expect(third.code).toBe(1);
    expect(third.err).toContain("cannot write o");
    expect(third.err).toMatch(/spec-cap asked: message \d+/);
    expect(t.rows("A-1")).toHaveLength(2);
    expect(t.asks()).toHaveLength(1);
    expect(t.events()).toHaveLength(1);
    const n = t.reviewer.prompts.length;
    const next = await t.spec("A-1");
    expect(next.err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(n);
  });

  test("the ask goes to the EM, and the owner has nothing pending", async () => {
    const t = setup();
    t.replies.push(reply(1), reply(2), reply(3));
    await t.spec("A-1");
    await t.spec("A-1");
    await t.spec("A-1");
    const pending = (to: string) => t.withStore((s) => s.pendingMessages([to]));
    expect(pending("em").filter((m) => m.type === "ask")).toHaveLength(1);
    expect(pending("owner")).toEqual([]);
    t.withStore((st) =>
      st.insertSession({
        session_id: "s-em",
        name: "em",
        role: "em",
        card_id: null,
        project: null,
        machine: "m",
        runtime: "claude",
        handle: "s-em",
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    const inbox = await t.cli(["inbox"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s-em",
    });
    expect(inbox.out).toContain("ask  owner  ");
    expect(inbox.out).not.toContain(" -> em");
    expect((await t.cli(["inbox"])).out).toBe("no messages\n");
    expect((await t.spec("A-1")).err).toContain("the EM was asked");
  });

  test("a tell to the owner keeps its route", async () => {
    const t = setup();
    expect((await t.cli(["tell", "owner", "BLOCKED hello"])).code).toBe(0);
    expect(t.withStore((s) => s.pendingMessages(["owner"]))).toHaveLength(1);
    expect(t.withStore((s) => s.pendingMessages(["em"]))).toEqual([]);
  });

  test("a release ask to the EM and an ask to the owner keep their routes", async () => {
    const t = setup();
    expect((await t.cli(["ask", "em", "release 1.0.0 now?"])).code).toBe(0);
    expect(
      (
        await t.cli([
          "ask",
          "owner",
          "BLOCKED waive F1 of A-1?",
          "--class",
          "goal",
          "--default",
          "skip",
        ])
      ).code,
    ).toBe(0);
    const to = (a: string) => t.withStore((s) => s.pendingMessages([a]).map((m) => m.text));
    expect(to("em")).toEqual(["release 1.0.0 now?"]);
    expect(to("owner")).toEqual(["BLOCKED waive F1 of A-1?"]);
  });

  test("the ask is from a TL session with no project, or from the owner outside a session", async () => {
    const t = setup();
    t.withStore((s) =>
      s.insertSession({
        session_id: "s-tl",
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: null,
        machine: "m",
        runtime: "claude",
        handle: "s-tl",
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
    t.replies.push(reply(1), reply(2));
    await t.spec("A-1");
    const path = join(tempDir(), "d");
    writeFileSync(path, `draft last\n${CRITERIA}`);
    const r = await t.cli(["review", "spec", path, "--card", "A-1"], {
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: "s-tl",
    });
    expect(r.code).toBe(1);
    expect(t.asks()[0]).toMatchObject({ from_addr: "s-tl", to_addr: "em" });
  });
});

describe("the shipped texts for the cap", () => {
  test("HEADER asks for the three finding line forms", () => {
    const src = readFileSync(join(REPO_ROOT, "src", "cli", "review-spec.ts"), "utf8");
    for (const form of ["'- [high] '", "'- [medium] '", "'- [low] '"]) {
      expect(src).toContain(form);
    }
  });
});

test("configured cap keeps follow-up and post-answer series limits", async () => {
  const t = setup({ spec: { rounds: 5 } });
  t.withStore((s) => {
    const id = s.addFollowup("c", "A-9", "later");
    const claim = s.claimFollowup("c", id, false);
    if (!claim.ok) throw new Error("claim");
    s.finishFiling("c", id, claim.token, "B-1");
  });
  for (let i = 0; i < 3; i++) {
    t.replies.push(reply(i));
    await t.spec("B-1");
  }
  expect((await t.spec("B-1")).err).toContain("had 3 spec reviews");
  expect(t.rows("B-1")).toHaveLength(3);
  expect(t.reviewer.prompts).toHaveLength(3);
  for (let i = 0; i < 5; i++) {
    t.replies.push(reply(i));
    await t.spec("A-1");
  }
  const ask = t.events().find((e) => e.data.card === "A-1")?.data.message;
  if (typeof ask !== "number") throw new Error("missing cap ask");
  t.withStore((s) => s.answerMessage(ask, "owner", "continue"));
  for (let i = 0; i < 5; i++) {
    t.replies.push(reply(6 + i));
    expect((await t.spec("A-1")).err).not.toContain("refused spec-cap");
  }
  expect(t.rows("A-1")).toHaveLength(10);
  expect(t.reviewer.prompts).toHaveLength(13);
  expect((await t.spec("A-1")).err).toContain("had 5 spec reviews");
  expect(t.reviewer.prompts).toHaveLength(13);
});

test("invalid spec rounds refuse review and preserve the config", async () => {
  for (const config of [
    { spec: { rounds: 0 } },
    { projects: { p: { repo: tempDir(), spec: { rounds: 11 } } } },
  ]) {
    const t = setup(config);
    const file = join(t.home, ".devd", "config.json");
    const before = readFileSync(file, "utf8");
    const result = await t.spec("A-1");
    expect(result.err).toContain("spec.rounds");
    expect(t.reviewer.prompts).toHaveLength(0);
    expect(readFileSync(file, "utf8")).toBe(before);
  }
});
