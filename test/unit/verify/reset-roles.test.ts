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
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { markCheckout, tempDir } from "../../helpers/tmp.ts";

const CARD = CardId.parse("A-1");
const LINT: VerifyError = { kind: "lint-failed", detail: "format", output: "" };
const TESTS: VerifyError = { kind: "tests-failed", detail: "1 failed", output: "" };

const ROLES: ("tl" | "em")[] = ["tl", "em"];

let home: string;
let check: string;
let fake: FakeTracker;
let next: VerifyError | null;
let n = 0;

beforeEach(() => {
  home = tempDir("verify-reset-roles-");
  mkdirSync(join(home, ".devd"));
  check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      verify_failure_limit: 3,
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_KEY",
          states: { ready: "Queued", in_progress: "Doing", in_review: "Checking", done: "Done" },
        },
      },
      projects: { p: { repo: "/r/o/one", connection: "one" } },
    }),
  );
  fake = new FakeTracker([{ id: "doing", name: "Doing" }]);
  fake.put("A-1", "Doing", "one", "", { rank: 1 });
  next = null;
});

function withStore<T>(f: (s: Store) => T): T {
  const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
  if (!s.ok) throw new Error(s.error.kind);
  try {
    return f(s.value);
  } finally {
    s.value.close();
  }
}

function session(role: "tl" | "em" | "engineer"): string {
  const id = `s${++n}`;
  withStore((s) =>
    s.insertSession({
      session_id: id,
      name: `${role}:${id}`,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1_000 + n,
    }),
  );
  return id;
}

async function devd(args: readonly string[], env: Record<string, string> = {}) {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`devd verify never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home, DEVD_TEST_KEY: "k", ...env },
    cwd: markCheckout(home),
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: fakeFactory({ one: fake }).factory,
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    verifyCard: async (): Promise<VerifyOutcome> => ({ result: null, error: next }),
  };
  const code = await main(["verify", ...args], deps);
  return { code, out, err };
}

const verify = () => devd(["--card", "A-1", "--check", check]);
const reset = (role: "tl" | "em" | "engineer") =>
  devd(["--reset", "A-1"], { DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: session(role) });
const budget = () => withStore((s) => s.verifyBudget(CARD, 3));

async function block() {
  next = TESTS;
  for (let i = 0; i < 3; i++) await verify();
}

describe("who resets the verify cap", () => {
  test.each(ROLES)("the %s role clears the block and is named in one comment", async (role) => {
    await block();
    expect(budget().blocked).toBe(true);
    const res = await reset(role);
    expect(res.code).toBe(0);
    expect(budget()).toEqual({ failures: 0, running: 0, blocked: false });
    expect(fake.comments).toHaveLength(1);
    expect(fake.comments[0]?.id).toBe("A-1");
    expect(fake.comments[0]?.body).toContain(`${role} role`);
  });

  test("an Engineer is refused and nothing changes", async () => {
    await block();
    const res = await reset("engineer");
    expect(res.code).toBe(1);
    expect(res.err).toContain("--reset is for the lead, owner, TL and EM");
    expect(budget().blocked).toBe(true);
    expect(fake.comments).toHaveLength(0);
  });

  test("a reset on an unblocked card does nothing, and a second reset adds no comment", async () => {
    const first = await reset("tl");
    expect(first.code).toBe(0);
    expect(first.out).toContain("not blocked");
    await block();
    await reset("tl");
    const again = await reset("tl");
    expect(again.out).toContain("not blocked");
    expect(fake.comments).toHaveLength(1);
  });
});

describe("a reset of a card that is not blocked", () => {
  test("a card with one failed verify keeps its count and gets no comment", async () => {
    next = TESTS;
    await verify();
    const res = await reset("tl");
    expect(res.out).toContain("not blocked");
    expect(budget().failures).toBe(1);
    expect(fake.comments).toHaveLength(0);
  });
});

describe("a reset that keeps live running rows", () => {
  test("a second reset with the same three live rows adds no comment", async () => {
    withStore((s) => {
      for (let i = 0; i < 3; i++) s.admitVerify(CARD, process.pid, undefined, () => false);
    });
    for (let i = 0; i < 2; i++) {
      expect((await reset("tl")).out).toContain("not blocked");
      expect(budget()).toEqual({ failures: 0, running: 3, blocked: false });
    }
    expect(withStore((s) => s.eventsOfKind("verify.reset").length)).toBe(0);
    expect(fake.comments).toHaveLength(0);
  });
});

describe("what counts toward the cap", () => {
  test("three runs that fail at lint or format leave the count at 0", async () => {
    next = LINT;
    for (let i = 0; i < 3; i++) expect((await verify()).code).toBe(1);
    expect(budget()).toEqual({ failures: 0, running: 0, blocked: false });
  });

  test("three runs that reach the test gate and fail block the card", async () => {
    await block();
    expect(budget()).toEqual({ failures: 3, running: 0, blocked: true });
  });
});
