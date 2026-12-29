import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import type { VerifyError, VerifyOutcome } from "../../../src/verify/verify.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const NO_PROOF: VerifyError = { kind: "no-proof", side: "base", detail: "no test ran" };
const TESTS_FAILED: VerifyError = { kind: "tests-failed", detail: "1 failed", output: "" };
const FAILS_ON_HEAD: VerifyError = { kind: "fails-on-head", outcomes: {} };
const HOST_LOADED: VerifyError = { kind: "host-loaded", output: "" };

let home: string;
let check: string;
let calls: string[];
let next: VerifyError | "throw" | null;

beforeEach(() => {
  home = tempDir("verify-attempts-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ verify_failure_limit: 3 }));
  check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  calls = [];
  next = null;
});

/** Lets the other commands run while a verify is in flight. */
async function slow() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

async function devd(args: readonly string[], inFlight: () => Promise<void> = async () => {}) {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: markCheckout(home),
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async (input): Promise<VerifyOutcome> => {
      calls.push(input.card);
      await inFlight();
      if (next === "throw") throw new Error("the verifier broke");
      return { result: null, error: next };
    },
  };
  const code = await main(["verify", ...args], deps);
  return { code, out, err };
}

const verify = (card = "A-1") => devd(["--card", card, "--check", check]);

function withStore<T>(f: (s: Store) => T): T {
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  try {
    // A base without the budget fails here by assertion, not by a missing method.
    expect(typeof s.value.verifyBudget).toBe("function");
    return f(s.value);
  } finally {
    s.value.close();
  }
}
const count = (card = "A-1") => withStore((s) => s.verifyBudget(CardId.parse(card), 3).failures);
const blocked = (card = "A-1") => withStore((s) => s.verifyBudget(CardId.parse(card), 3).blocked);
const resets = () => withStore((s) => s.eventsOfKind("verify.reset").length);

async function block(card = "A-1") {
  next = NO_PROOF;
  for (let i = 0; i < 3; i++) await verify(card);
}

describe("devd verify counts failed verifies", () => {
  test("three no-proof failures block the card", async () => {
    next = NO_PROOF;
    const seen: [number, boolean][] = [];
    for (let i = 0; i < 3; i++) {
      await verify();
      seen.push([count(), blocked()]);
    }
    expect(seen).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
  });

  test("four runs after the block refuse with the reason and do not call the verifier", async () => {
    await block();
    expect(calls).toHaveLength(3);
    for (let i = 0; i < 4; i++) {
      const res = await verify();
      expect(res.code).toBe(1);
      expect(res.err).toContain("blocked after 3 failed verifies");
    }
    expect(calls).toHaveLength(3);
    expect(count()).toBe(3);
  });

  test("a test fail, a fails-on-head and a no-proof each add 1 and a mix blocks", async () => {
    const kinds: VerifyError[] = [TESTS_FAILED, FAILS_ON_HEAD, NO_PROOF];
    for (const [i, error] of kinds.entries()) {
      next = error;
      await verify();
      expect(count()).toBe(i + 1);
    }
    expect(blocked()).toBe(true);
  });

  test("a passing verify leaves the count as it was", async () => {
    next = NO_PROOF;
    await verify();
    next = null;
    const res = await verify();
    expect(res.code).toBe(0);
    expect(count()).toBe(1);
    expect(blocked()).toBe(false);
  });

  test("a host too loaded to judge, and a thrown error, leave the count as it was", async () => {
    next = NO_PROOF;
    await verify();
    next = HOST_LOADED;
    expect((await verify()).code).toBe(3);
    next = "throw";
    await expect(verify()).rejects.toThrow("the verifier broke");
    expect(count()).toBe(1);
    // Neither took a slot for good: two more failures still reach 3, then the card blocks.
    next = NO_PROOF;
    await verify();
    await verify();
    expect(blocked()).toBe(true);
    expect(calls).toHaveLength(5);
  });

  test("an invalid and a missing check file leave the count as it was", async () => {
    next = NO_PROOF;
    await verify();
    writeFileSync(check, "{not json");
    expect((await verify()).code).toBe(2);
    expect((await devd(["--card", "A-1", "--check", join(home, "missing.json")])).code).toBe(2);
    expect(count()).toBe(1);
    expect(calls).toHaveLength(1);
  });

  test("a command validation failure leaves a count of 2 at 2", async () => {
    await verify();
    next = NO_PROOF;
    await verify();
    await verify();
    expect(count()).toBe(2);
    for (const args of [
      ["--card", "", "--check", check],
      ["--check", check],
    ]) {
      expect((await devd(args)).code).toBe(2);
    }
    expect(count()).toBe(2);
    expect(blocked()).toBe(false);
  });

  test("counts, blocks and resets are per card", async () => {
    await block("A-1");
    next = null;
    expect((await verify("B-1")).code).toBe(0);
    expect(calls.filter((c) => c === "B-1")).toHaveLength(1);
    expect(blocked("A-1")).toBe(true);
    expect([count("B-1"), blocked("B-1")]).toEqual([0, false]);
    next = NO_PROOF;
    await verify("B-1");
    await devd(["--reset", "A-1"]);
    expect([count("A-1"), count("B-1")]).toEqual([0, 1]);
  });
});

describe("devd verify --reset", () => {
  test("clears a blocked card, writes one event, and verify runs again", async () => {
    await block();
    const res = await devd(["--reset", "A-1"]);
    expect(res.code).toBe(0);
    expect([count(), blocked(), resets()]).toEqual([0, false, 1]);
    next = NO_PROOF;
    await verify();
    expect(count()).toBe(1);
    // The card is not blocked, so a second reset does nothing.
    expect((await devd(["--reset", "A-1"])).out).toContain("not blocked");
    next = null;
    expect((await verify()).code).toBe(0);
    expect(calls).toHaveLength(5);
    expect([count(), blocked(), resets()]).toEqual([1, false, 1]);
  });

  test("takes no other flag", async () => {
    const res = await devd(["--reset", "A-1", "--card", "A-1"]);
    expect(res.code).toBe(2);
    expect(resets()).toBe(0);
  });
});

describe("devd verify with commands at once", () => {
  test("five commands on one database start exactly one verify", async () => {
    next = NO_PROOF;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => devd(["--card", "A-1", "--check", check], slow)),
    );
    expect(calls).toHaveLength(1);
    expect(results.map((r) => r.code)).toEqual([1, 1, 1, 1, 1]);
    expect(results.filter((r) => r.err.includes("already-running"))).toHaveLength(4);
    expect([count(), blocked()]).toEqual([1, false]);
  });

  test("a command with a fresh connection over the same database still refuses", async () => {
    await block();
    const res = await devd(["--card", "A-1", "--check", check]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("blocked after 3 failed verifies");
    expect(calls).toHaveLength(3);
    expect(count()).toBe(3);
  });
});
