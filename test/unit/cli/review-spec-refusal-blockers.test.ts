/**
 * The real `devd review spec` command: an unchanged draft after a FAIL and a card past the spec cap
 * are refused, and each refusal opens one blocker for the TL of the project with its typed cause.
 * Command: bun test test/unit/cli/review-spec-refusal-blockers.test.ts
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { storeDraft } from "../../helpers/spec-draft.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const CRITERIA = "\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const START = 1_800_000_000_000;

function setup(rounds: number, caller = false) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const dir = checkoutDir();
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: { p: { repo: dir } },
      spec: { rounds },
      // An install with a tech lead: the blocker is held by `tl:p`.
      machines: { a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } } },
    }),
  );
  const clock = new FakeClock(START);
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: FAIL\nx", usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const spec = async (name: string, text: string, ...more: string[]) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    storeDraft(join(home, ".devd", "devd.db"), "A-1", path);
    let err = "";
    const deps: CliDeps = {
      clock,
      env: caller
        ? { HOME: home, DEVD_SESSION_ID: "em-1", DEVD_SESSION_SECRET: "s" }
        : { HOME: home },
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
    const code = await main(
      ["review", "spec", path, "--card", "A-1", "--project", "p", ...more],
      deps,
    );
    return { code, err };
  };
  const seedEm = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    s.value.insertSession({
      session_id: "em-1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "em-1",
      cwd: dir,
      status: "running",
      started_at: START,
    });
    for (const id of ["em-1", "eng-1"]) s.value.setSessionSecretHash(id, hashSessionSecret("s"));
    s.value.close();
  };
  const blockers = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.listBlockers({ card: "A-1" });
    } finally {
      s.value.close();
    }
  };
  const seedRound = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    s.value.addSpecReview({
      card_id: "A-1",
      round: 1,
      verdict: "FAIL",
      reply: "VERDICT: FAIL\n- [high] old finding\n",
      draft_sha256: "1",
      draft: "old draft",
    });
    seedSpecState(s.value, "A-1", "FAIL", "old draft");
    s.value.close();
  };
  const failNoticeWrites = () => {
    const raw = new Database(join(home, ".devd", "devd.db"));
    raw.run(
      "CREATE TRIGGER fail_notice BEFORE INSERT ON events WHEN NEW.kind = 'spec.cap-noticed' BEGIN SELECT RAISE(ABORT, 'notice write failed'); END",
    );
    raw.close();
  };
  return { spec, blockers, clock, seedEm, failNoticeWrites, seedRound };
}

test("an unchanged draft after a FAIL is refused and opens one typed blocker, once", async () => {
  const t = setup(3);
  const text = `same\n${CRITERIA}`;
  await t.spec("f", text);
  expect(t.blockers()).toEqual([]);
  const r = await t.spec("f", text);
  expect(r.err).toContain("refused spec-unchanged");
  const [b, ...rest] = t.blockers();
  expect(rest).toEqual([]);
  expect(b).toMatchObject({
    owner: "tl:p",
    cause: "spec-review.unchanged",
    remedy_kind: "card-edit",
    deadline_at: START + 30 * 60_000,
  });
  await t.spec("f", text);
  expect(t.blockers()).toHaveLength(1);
});

test("a card past the spec cap is refused and opens one blocker of another cause", async () => {
  const t = setup(1);
  await t.spec("a", `one\n${CRITERIA}`);
  const r = await t.spec("b", `two\n${CRITERIA}`);
  expect(r.err).toContain("refused spec-cap");
  const causes = t.blockers().map((b) => b.cause);
  expect(causes.length).toBe(1);
  expect(causes[0]).toBe("spec-review.cap");
  expect(new Set(t.blockers().map((b) => b.id)).size).toBe(t.blockers().length);
});

test("a capped card with a running EM gets a decision notice and one cap-notice blocker", async () => {
  const t = setup(1, true);
  t.seedEm();
  await t.spec("a", `one\n${CRITERIA}`);
  const r = await t.spec("b", `two\n${CRITERIA}`);
  expect(r.err).toContain("refused spec-cap");
  expect(t.blockers().map((b) => b.cause)).toEqual(["spec-review.cap-notice"]);
});

test("a cap gate whose store write fails opens one cap-gate-failed blocker", async () => {
  const t = setup(1, true);
  t.seedEm();
  t.seedRound();
  t.failNoticeWrites();
  const r = await t.spec("c", `three\n${CRITERIA}`);
  expect(r.code).toBe(1);
  expect(r.err).toContain("notice write failed");
  expect(t.blockers().map((b) => b.cause)).toEqual(["spec-review.cap-gate-failed"]);
});
