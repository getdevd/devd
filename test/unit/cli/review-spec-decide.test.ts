import { describe, expect, test } from "bun:test";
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
import { storeDraft } from "../../helpers/spec-draft.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const FAIL = "VERDICT: FAIL\n- [high] claim X is wrong\n";
// A repeat review keeps a finding open with an open line; a new high needs a quoted added line.
const OPEN = "VERDICT: FAIL\n- [open E1] claim X is wrong\n";
const PASS = "VERDICT: PASS\n";

function setup(config: object = { spec: { rounds: 2 } }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: { p: { repo: join(home, "project") } },
      ...config,
    }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: replies.shift() ?? PASS, usage: USAGE }),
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
  const spec = (card: string, env: Record<string, string> = {}, text?: string) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, (text ?? `draft ${n}\n`) + CRITERIA);
    storeDraft(dbPath, card, path);
    return cli(["review", "spec", path, "--card", card], env);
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
  const session = (id: string, role: "em" | "tl" | "engineer", project: string | null) =>
    withStore((s) =>
      s.insertSession({
        session_id: id,
        name: role === "tl" ? `tl:${project}` : id,
        role,
        card_id: null,
        project,
        machine: "m",
        runtime: "claude",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
      }),
    );
  const events = (kind: string) => withStore((s) => s.eventsOfKind(kind));
  const decide = (card: string, args: string[], env: Record<string, string> = {}) =>
    cli(["review", "spec-decide", card, ...args], env);
  return { reviewer, replies, cli, spec, withStore, session, events, decide };
}

type T = ReturnType<typeof setup>;
const TL = { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-tl" };

/** A TL session of project p and a card A-1 that failed twice, so a notice is stored. */
async function noticed(t: T, card = "A-1") {
  t.session("s-tl", "tl", "p");
  t.replies.push(FAIL, OPEN);
  await t.spec(card, TL);
  return t.spec(card, TL);
}

const messages = (t: T) =>
  t.withStore((s) => [1, 2, 3, 4, 5, 6].map((i) => s.getMessage(i)).filter((m) => m !== null));

describe("devd review spec: the cap notice", () => {
  test("a TL session gets a notice to its own TL, no ask", async () => {
    const t = setup();
    const second = await noticed(t);
    const [notice] = messages(t);
    expect(messages(t)).toHaveLength(1);
    expect(notice).toMatchObject({ type: "message", to_addr: "tl:p" });
    expect(notice?.text).toContain("A-1: spec review reached its 2 review rounds");
    expect(notice?.text).toContain("E1. claim X is wrong");
    expect(notice?.text).toContain("devd review spec-decide A-1");
    expect(t.events("spec.cap-noticed")).toHaveLength(1);
    expect(t.events("spec.cap-asked")).toEqual([]);
    expect(second.err).toContain(`spec-cap: decision asked from tl:p (message ${notice?.id})`);
  });

  test("a running EM gets the notice; a call outside a session keeps the ask", async () => {
    const t = setup();
    t.session("s-em", "em", null);
    t.session("s-tl", "tl", "p");
    t.replies.push(FAIL, OPEN, FAIL, OPEN);
    await t.spec("A-1", TL);
    await t.spec("A-1", TL);
    expect(messages(t)[0]).toMatchObject({ type: "message", to_addr: "em" });
    await t.spec("A-2");
    await t.spec("A-2");
    expect(messages(t)[1]).toMatchObject({ type: "ask", from_addr: "owner" });
    expect(t.events("spec.cap-noticed")).toHaveLength(1);
  });

  test("a third call before a decision makes no reviewer call and stores nothing", async () => {
    const t = setup();
    await noticed(t);
    const id = messages(t)[0]?.id;
    const calls = t.reviewer.prompts.length;
    const third = await t.spec("A-1", TL);
    expect(third.err).toContain(
      `refused spec-cap: A-1 had 2 spec reviews (spec.rounds); a decision was asked from tl:p (message ${id})`,
    );
    expect(third.err).toContain(
      "Waive also needs --finding E<n>; choice owner only forwards the question and does not clear the cap.",
    );
    expect(third.err).toContain(
      'clear it with: devd review spec-decide A-1 --choice split|scope|waive --reason "<text>"',
    );
    await t.spec("A-1", TL);
    expect(t.reviewer.prompts).toHaveLength(calls);
    expect(messages(t)).toHaveLength(1);
    expect(t.events("spec.cap-noticed")).toHaveLength(1);
    expect(t.withStore((s) => s.specReviewsForCard("A-1"))).toHaveLength(2);
  });

  test("a TL session with no project stores the ask", async () => {
    const t = setup();
    t.session("s-tl", "tl", null);
    t.replies.push(FAIL, OPEN);
    await t.spec("A-1", TL);
    await t.spec("A-1", TL);
    expect(messages(t)[0]).toMatchObject({ type: "ask" });
    expect(t.events("spec.cap-noticed")).toEqual([]);
  });

  test("a PASS is not counted: a notice needs two rounds after it", async () => {
    const t = setup();
    t.session("s-tl", "tl", "p");
    t.replies.push(PASS, OPEN, OPEN);
    await t.spec("A-1", TL);
    await t.spec("A-1", TL);
    expect(messages(t)).toEqual([]);
    expect(t.events("spec.cap-noticed")).toEqual([]);
    await t.spec("A-1", TL);
    expect(messages(t)).toHaveLength(1);
    expect(messages(t)[0]).toMatchObject({ to_addr: "tl:p" });
    expect(messages(t)[0]?.text).toContain("A-1: spec review reached its 2 review rounds");
    t.replies.push(FAIL, "VERDICT: PASS\n- [low] second note\n", PASS);
    for (let i = 0; i < 3; i++) await t.spec("A-5", TL);
    expect(t.reviewer.prompts).toHaveLength(6);
    expect(messages(t)).toHaveLength(1);
  });
});

describe("devd review spec-decide", () => {
  test("a waive decision records the finding and starts a series of the configured rounds", async () => {
    const t = setup();
    await noticed(t);
    const r = await t.decide(
      "A-1",
      ["--choice", "waive", "--finding", "E1", "--reason", "the claim is right on main"],
      TL,
    );
    expect(r.code).toBe(0);
    const [decision] = t.events("spec.decision");
    expect(t.events("spec.decision")).toHaveLength(1);
    expect(decision?.data).toMatchObject({
      card: "A-1",
      choice: "waive",
      finding: "claim X is wrong",
      by: "s-tl",
    });
    const again = await t.decide("A-1", ["--choice", "scope", "--reason", "x"], TL);
    expect(again.code).toBe(2);
    expect(again.err).toContain("no open spec-cap notice for A-1");
    t.replies.push(OPEN);
    const calls = t.reviewer.prompts.length;
    const final = await t.spec("A-1", TL, "draft 2\n");
    expect(final.code).toBe(1);
    expect(t.reviewer.prompts).toHaveLength(calls + 1);
    const prompt = t.reviewer.prompts.at(-1) ?? "";
    expect(prompt).toContain("The EM or TL decided:");
    expect(prompt).toContain("waive: the claim is right on main");
    expect(prompt).toContain("This finding is waived; do not raise it again: claim X is wrong");
    expect(prompt).toContain(
      "Treat the EM or TL's decision above as settled. Do not raise a finding that reopens it.",
    );
    expect(prompt).toContain("This is a repeat review.");
    expect(t.events("spec.cap-asked")).toHaveLength(0);
    t.replies.push(OPEN);
    expect((await t.spec("A-1", TL, "draft 3\n")).code).toBe(1);
    expect(t.reviewer.prompts).toHaveLength(calls + 2);
    const ask = messages(t).find((m) => m.type === "ask");
    expect(ask?.text).toContain("did not pass after 2 rounds");
    expect(t.events("spec.cap-asked")).toHaveLength(1);
    const refused = await t.spec("A-1", TL);
    expect(refused.err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(calls + 2);
  });

  test("a final round that passes stores no ask", async () => {
    const t = setup();
    await noticed(t);
    await t.decide("A-1", ["--choice", "scope", "--reason", "drop criterion 3"], TL);
    t.replies.push(PASS);
    expect((await t.spec("A-1", TL)).code).toBe(0);
    expect(t.events("spec.cap-asked")).toEqual([]);
    expect(t.withStore((s) => s.specReviewsForCard("A-1").at(-1)?.verdict)).toBe("PASS");
  });

  test("split, scope and waive each start a series of the configured rounds", async () => {
    for (const choice of ["split", "scope", "waive"]) {
      const t = setup();
      await noticed(t);
      const extra = choice === "waive" ? ["--finding", "E1"] : [];
      const done = await t.decide(
        "A-1",
        ["--choice", choice, "--reason", `why ${choice}`, ...extra],
        TL,
      );
      expect(done.code).toBe(0);
      t.replies.push(OPEN);
      expect((await t.spec("A-1", TL)).err).not.toContain("refused spec-cap");
      expect(t.reviewer.prompts.at(-1)).toContain("The EM or TL decided:");
      expect(t.reviewer.prompts.at(-1)).toContain(`${choice}: why ${choice}`);
      t.replies.push(OPEN);
      expect((await t.spec("A-1", TL)).err).not.toContain("refused spec-cap");
      const calls = t.reviewer.prompts.length;
      expect((await t.spec("A-1", TL)).err).toContain("refused spec-cap");
      expect(t.reviewer.prompts).toHaveLength(calls);
    }
  });

  test("an unchanged draft is allowed after waive and refused after scope", async () => {
    for (const choice of ["waive", "scope"]) {
      const t = setup();
      t.session("s-tl", "tl", "p");
      t.replies.push(FAIL, OPEN);
      await t.spec("A-1", TL, "first\n");
      await t.spec("A-1", TL, "same\n");
      const extra = choice === "waive" ? ["--finding", "E1"] : [];
      await t.decide("A-1", ["--choice", choice, "--reason", "r", ...extra], TL);
      t.replies.push(OPEN);
      const calls = t.reviewer.prompts.length;
      const r = await t.spec("A-1", TL, "same\n");
      if (choice === "waive") expect(t.reviewer.prompts).toHaveLength(calls + 1);
      else {
        expect(r.err).toContain("refused spec-unchanged");
        expect(t.reviewer.prompts).toHaveLength(calls);
      }
    }
  });

  test("split and scope retain the substantive failure after an inconclusive capped round", async () => {
    for (const choice of ["split", "scope"]) {
      const t = setup();
      t.session("s-tl", "tl", "p");
      t.replies.push(FAIL, "no verdict");
      await t.spec("A-1", TL, "draft A\n");
      await t.spec("A-1", TL, "draft B\n");
      expect(t.withStore((s) => s.specReviewsForCard("A-1").map((r) => r.verdict))).toEqual([
        "FAIL",
        "NONE",
      ]);
      expect((await t.decide("A-1", ["--choice", choice, "--reason", "r"], TL)).code).toBe(0);
      const calls = t.reviewer.prompts.length;
      // The stored text is draft B, the last one saved: the decision left it `spec-failed`.
      expect((await t.spec("A-1", TL, "draft B\n")).err).toContain("refused spec-unchanged");
      expect(t.reviewer.prompts).toHaveLength(calls);
      t.replies.push(OPEN);
      expect((await t.spec("A-1", TL, "draft C\n")).err).not.toContain("refused spec-unchanged");
      expect(t.reviewer.prompts).toHaveLength(calls + 1);
    }
  });

  test("a decision from an EM and from the owner records who decided", async () => {
    const t = setup();
    await noticed(t);
    t.session("s-em", "em", null);
    expect(
      (
        await t.decide("A-1", ["--choice", "scope", "--reason", "r"], {
          DEVD_SESSION_SECRET: "test-secret",
          DEVD_SESSION_ID: "s-em",
        })
      ).code,
    ).toBe(0);
    expect(t.events("spec.decision")[0]?.data.by).toBe("s-em");
    const o = setup();
    await noticed(o);
    expect((await o.decide("A-1", ["--choice", "split", "--reason", "r"])).code).toBe(0);
    expect(o.events("spec.decision")[0]?.data.by).toBe("owner");
  });

  test("refused calls exit 2 and change nothing", async () => {
    const t = setup();
    await noticed(t);
    t.session("s-eng", "engineer", null);
    const bad: [string[], Record<string, string>, string][] = [
      [
        ["--choice", "scope", "--reason", "r"],
        { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-eng" },
        "only the EM, a TL or the owner may decide",
      ],
      [["--choice", "waive", "--reason", "r"], TL, "needs --finding"],
      [["--choice", "split", "--finding", "E1", "--reason", "r"], TL, "--finding"],
      [["--choice", "scope", "--finding", "E1", "--reason", "r"], TL, "--finding"],
      [["--choice", "owner", "--finding", "E1", "--reason", "r"], TL, "--finding"],
      [["--choice", "waive", "--finding", "E9", "--reason", "r"], TL, "E9"],
      [["--choice", "scope", "--reason", "x".repeat(501)], TL, "reason"],
      [["--choice", "scope", "--reason", ""], TL, "reason"],
      [["--choice", "merge", "--reason", "r"], TL, "choice"],
    ];
    for (const [args, env, text] of bad) {
      const r = await t.decide("A-1", args, env);
      expect(r.code).toBe(2);
      expect(r.err).toContain(text);
    }
    const none = await t.decide("A-9", ["--choice", "scope", "--reason", "r"], TL);
    expect(none.code).toBe(2);
    expect(none.err).toContain("no open spec-cap notice for A-9");
    expect(t.events("spec.decision")).toEqual([]);
    expect(messages(t)).toHaveLength(1);
  });

  test("--choice owner stores the ask and the decision; the next call is refused", async () => {
    const t = setup();
    await noticed(t);
    expect((await t.decide("A-1", ["--choice", "owner", "--reason", "too big"], TL)).code).toBe(0);
    expect(t.events("spec.decision")).toHaveLength(1);
    expect(messages(t).filter((m) => m.type === "ask")).toHaveLength(1);
    const calls = t.reviewer.prompts.length;
    expect((await t.spec("A-1", TL)).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(calls);
  });

  test("devd review usage lists spec-decide", async () => {
    const t = setup();
    const r = await t.cli(["review"]);
    expect(r.err).toContain(
      "devd review spec-decide <card> --choice <split|scope|waive|owner> --reason <text> [--finding E<n>]",
    );
  });
});

test("owner forwarding reports the cap recorded for the card", async () => {
  const t = setup({
    spec: { rounds: 4 },
    projects: { p: { repo: tempDir(), spec: { rounds: 5 } } },
  });
  t.session("s-tl", "tl", "p");
  t.withStore((s) => {
    for (let round = 1; round <= 5; round++) {
      s.addSpecReview({
        card_id: "A-1",
        round,
        verdict: "FAIL",
        reply: FAIL,
        draft_sha256: `sha${round}`,
        draft: `draft ${round}`,
      });
      seedSpecState(s, "A-1", "FAIL", `draft ${round}`);
    }
    const message = s.addMessage({
      kind: "session-tell",
      type: "message",
      from: "s-tl",
      to: "tl:p",
      text: "cap",
    });
    s.appendEvent("spec.cap-noticed", { card: "A-1", message, to: "tl:p", after_round: 5 });
  });
  const result = await t.decide("A-1", ["--choice", "owner", "--reason", "decide"], TL);
  expect(result.code).toBe(0);
  const ask = t.withStore((s) => s.pendingMessages(["em"]).find((m) => m.type === "ask"));
  expect(ask?.text).toContain("did not pass after 5 rounds");
});
