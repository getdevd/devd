import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const CAP =
  "devd verify: A-1: 2 failed and 1 running verifies already reach the cap of 3; rerun when they end";
const CONFIG = {
  claude_model: "claude-opus-5-5",
  verify_failure_limit: 3,
  machines: { hq: { slots: 4 } },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/repo/p", connection: "c" } },
};
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

test("the tick resets an eligible card and leaves another card's rows alone", async () => {
  expect(typeof Store.prototype.requestVerifyReset).toBe("function");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(1_800_000_000_000);
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const A = CardId.parse("A-1");
  const B = CardId.parse("B-1");
  const settle = (s: Store, card: CardId) => {
    const a = s.admitVerify(card).admitted;
    if (a === null) throw new Error("refused");
    s.settleVerify(card, a, true);
  };
  db((s) => {
    for (const card of [A, B]) {
      settle(s, card);
      settle(s, card);
      clock.advance(-20 * MIN);
      s.admitVerify(card);
      clock.advance(20 * MIN);
    }
    s.appendEvent("card.blocked", { card: "A-1", session: "s-1", reason: CAP });
    s.requestVerifyReset(A, "the runner was out of disk");
  });
  const rowsOfB = db((s) => s.cardEvents("B-1").map((e) => e.id));
  expect(db((s) => s.admitVerify(A, process.pid, 3).admitted)).toBeNull();

  const { factory } = fakeFactory({ c: new FakeTracker(STATES) });
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" })),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        // The machine this test runs on must not decide the resource gate of the verify below.
        hostLoad: () => ({ load1: 0, cores: 8 }),
        hostDisk: () => ({ percent: 10, availableBytes: 500 * 2 ** 30 }),
      },
    },
  };
  expect(await main(["tick"], deps)).toBe(0);

  const resets = db((s) => s.eventsOfKind("verify.reset"));
  expect(resets).toHaveLength(1);
  expect(resets[0]?.data).toMatchObject({
    card: "A-1",
    host: "hq",
    cause: "the runner was out of disk",
  });
  expect(db((s) => s.verifyBudget(A).failures)).toBe(0);
  expect(db((s) => s.cardEvents("B-1").map((e) => e.id))).toEqual(rowsOfB);
  expect(db((s) => s.verifyBudget(B))).toEqual({ failures: 2, running: 1, blocked: false });

  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  let err = "";
  let started = 0;
  const code = await main(["verify", "--card", "A-1", "--check", check], {
    ...deps,
    // Run by hand from a checkout: outside one, verify would look for the card's worktree.
    cwd: markCheckout(home),
    err: (t) => {
      err += t;
    },
    verifyCard: async () => {
      started++;
      return { error: null, result: null, followup: null };
    },
  });
  expect(err).not.toContain("already reach the cap");
  expect(started).toBe(1);
  expect(code).toBe(0);
});
