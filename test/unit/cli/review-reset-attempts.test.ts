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
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

function setup() {
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000);
  const store = (() => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    return s.value;
  })();
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: new FakeReviewer(() => ok({ message: "VERDICT: PASS", usage: USAGE })).factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
      writeFile: undefined,
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  const bump = (card: string, n: number) => {
    for (let i = 0; i < n; i++) store.recordNoVerdictAttempt(card);
  };
  return { home, clock, store, cli, bump };
}

describe("resetNoVerdictAttempts", () => {
  test("sets the count of the card to 0", () => {
    const t = setup();
    t.bump("MOX-1", 3);
    expect(t.store.reviewBudget("MOX-1").no_verdict_attempts).toBe(3);
    expect(typeof t.store.resetNoVerdictAttempts).toBe("function");
    t.store.resetNoVerdictAttempts("MOX-1");
    expect(t.store.reviewBudget("MOX-1").no_verdict_attempts).toBe(0);
    t.store.close();
  });

  test("leaves another card, and the rounds and cap of the same card, unchanged", () => {
    const t = setup();
    t.bump("MOX-1", 3);
    t.bump("MOX-2", 2);
    const a = t.store.reviewBudget("MOX-1");
    const b = t.store.reviewBudget("MOX-2");
    expect(typeof t.store.resetNoVerdictAttempts).toBe("function");
    t.store.resetNoVerdictAttempts("MOX-1");
    expect(t.store.reviewBudget("MOX-2")).toEqual(b);
    expect(t.store.reviewBudget("MOX-1")).toEqual({ ...a, no_verdict_attempts: 0 });
    t.store.close();
  });

  test("the review gate refuses at 3 attempts and allows the call after the reset", async () => {
    const t = setup();
    t.bump("MOX-1", 3);
    const gate = await import("../../../src/gates/review/gate.ts");
    expect(gate.allowanceFor).toBeDefined();
    const first = await gate.allowanceFor(t.store, "MOX-1", "b");
    expect(first.refusal?.kind).toBe("no-verdict-limit");
    expect(typeof t.store.resetNoVerdictAttempts).toBe("function");
    t.store.resetNoVerdictAttempts("MOX-1");
    const second = await gate.allowanceFor(t.store, "MOX-1", "b");
    expect(second.refusal).toBeNull();
    t.store.close();
  });
});

describe("devd review reset-attempts", () => {
  test("resets the count, prints one line and exits 0", async () => {
    const t = setup();
    t.bump("MOX-1", 3);
    const r = await t.cli(["review", "reset-attempts", "MOX-1"]);
    expect(r.out).toBe("reset no-verdict attempts for MOX-1\n");
    expect(r.code).toBe(0);
    expect(t.store.reviewBudget("MOX-1").no_verdict_attempts).toBe(0);
    t.store.close();
  });

  test("a card with no budget row exits 0 and creates no row", async () => {
    const t = setup();
    t.bump("MOX-1", 1);
    const r = await t.cli(["review", "reset-attempts", "MOX-9"]);
    expect(r.out).toBe("reset no-verdict attempts for MOX-9\n");
    expect(r.code).toBe(0);
    const probe = t.store.reviewBudget("MOX-9");
    expect(probe.no_verdict_attempts).toBe(0);
    t.store.close();
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(t.home, ".devd", "devd.db"), { readonly: true });
    const rows = db.query("SELECT card_id FROM review_budgets").all();
    db.close();
    expect(rows).toEqual([{ card_id: "MOX-1" }]);
  });

  test("no id exits with the usage code and prints the usage", async () => {
    const t = setup();
    const r = await t.cli(["review", "reset-attempts"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("usage: devd review");
    t.store.close();
  });
});
