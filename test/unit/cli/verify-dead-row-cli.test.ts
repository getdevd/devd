import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const A = CardId.parse("A-1");

function devd(home: string, check: string) {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: markCheckout(home),
    out: (t) => (out += t),
    err: (t) => (err += t),
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async () => ({ result: null, error: null }),
  };
  return main(["verify", "--card", "A-1", "--check", check], deps).then((code) => ({
    code,
    out,
    err,
  }));
}

function setup(checkText: string) {
  const home = tempDir("verify-dead-row-cli-");
  mkdirSync(join(home, ".devd"));
  const check = join(home, "check.json");
  writeFileSync(check, checkText);
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  return { home, check, store: s.value };
}

describe("devd verify with a dead running row", () => {
  test("a card at 2 failures and 1 dead row is admitted", async () => {
    const { home, check, store } = setup(JSON.stringify({ no_behaviour: "docs" }));
    for (let i = 0; i < 2; i++) {
      const { admitted } = store.admitVerify(A, process.pid);
      store.settleVerify(A, admitted ?? -1, true);
    }
    store.admitVerify(A, 2 ** 22 + 12345);
    expect(store.verifyBudget(A)).toMatchObject({ failures: 2, running: 1 });
    const res = await devd(home, check);
    expect(res.code).toBe(0);
    expect(res.err).not.toContain("reach the cap");
    expect(res.out).toContain("released a running row whose process is gone");
    expect(store.verifyBudget(A)).toMatchObject({ failures: 2, running: 0 });
  });
});

describe("devd verify with a malformed check", () => {
  test.each([
    ["bad JSON", "{not json"],
    ["a schema error", JSON.stringify({ no_behaviour: 5 })],
  ])("%s exits 2 and takes no slot", async (_n, text) => {
    const { home, check, store } = setup(text);
    const res = await devd(home, check);
    expect(res.code).toBe(2);
    expect(store.eventsOfKind("verify.admitted").length).toBe(0);
    expect(store.verifyBudget(A).failures).toBe(0);
  });
});
