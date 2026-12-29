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
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const FAIL = "VERDICT: FAIL\n- [high] claim X is wrong\n";
// A repeat review keeps a finding open with an open line; a new high needs a quoted added line.
const OPEN = "VERDICT: FAIL\n- [open E1] claim X is wrong\n";
const PASS = "VERDICT: PASS\n";

function setup(config: object = { spec: { rounds: 9 } }) {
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
const ROUNDS = 9;

/** Runs the card to the cap: one FAIL and then repeats that keep the finding open. */
async function toCap(t: T, env: Record<string, string>) {
  t.replies.push(FAIL);
  for (let i = 1; i < ROUNDS; i++) t.replies.push(OPEN);
  for (let i = 0; i < ROUNDS; i++) await t.spec("A-1", env);
}

/** Runs `count` more reviews; each must run, and the next must be refused. */
async function holdsSeries(t: T, env: Record<string, string>) {
  for (let i = 0; i < ROUNDS; i++) {
    t.replies.push(OPEN);
    const before = t.reviewer.prompts.length;
    const r = await t.spec("A-1", env);
    expect(r.err).not.toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(before + 1);
  }
  const before = t.reviewer.prompts.length;
  expect((await t.spec("A-1", env)).err).toContain("refused spec-cap");
  expect(t.reviewer.prompts).toHaveLength(before);
}

describe("devd review spec: a series after a reset holds the configured rounds", () => {
  test("an EM answer to the latest cap ask allows nine reviews and refuses the tenth", async () => {
    const t = setup();
    await toCap(t, {});
    const ask = Number(t.events("spec.cap-asked").at(-1)?.data.message);
    t.withStore((s) => s.answerMessage(ask, "em", "continue"));
    await holdsSeries(t, {});
  });

  for (const choice of ["split", "scope", "waive"]) {
    test(`a ${choice} decision allows nine reviews and refuses the tenth`, async () => {
      const t = setup();
      t.session("s-tl", "tl", "p");
      await toCap(t, TL);
      const extra = choice === "waive" ? ["--finding", "E1"] : [];
      const done = await t.decide(
        "A-1",
        ["--choice", choice, "--reason", `why ${choice}`, ...extra],
        TL,
      );
      expect(done.code).toBe(0);
      await holdsSeries(t, TL);
    });
  }

  test("a TL answer to the latest ask does not start a series", async () => {
    const t = setup();
    await toCap(t, {});
    const ask = Number(t.events("spec.cap-asked").at(-1)?.data.message);
    t.withStore((s) => s.answerMessage(ask, "tl:p", "go on"));
    t.replies.push(OPEN);
    const before = t.reviewer.prompts.length;
    expect((await t.spec("A-1")).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(before);
    expect(t.events("spec.series-reset")).toEqual([]);
  });

  test("a card with no reset stops at the cap", async () => {
    const t = setup();
    await toCap(t, {});
    expect(t.withStore((s) => s.specReviewsForCard("A-1"))).toHaveLength(ROUNDS);
    t.replies.push(OPEN);
    const before = t.reviewer.prompts.length;
    expect((await t.spec("A-1")).err).toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(before);
  });
});
