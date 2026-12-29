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

/** A reply: plain text (the fake sets `verdict` from its first line) or a structured one. */
type Reply = string | Record<string, unknown>;

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, spec: { rounds: 5 } }),
  );
  const dir = checkoutDir();
  const replies: Reply[] = [];
  const reviewer = new FakeSpecReviewer(() => {
    const next = replies.shift() ?? "VERDICT: PASS";
    return typeof next === "string"
      ? ok({ message: next, usage: USAGE })
      : ok({ message: "ignored", usage: USAGE, structured: next });
  });
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let n = 0;
  async function spec(draft: string) {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, draft + CRITERIA);
    let out = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never starts a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never ships");
      },
      readStdin: async () => "",
    };
    const code = await main(["review", "spec", path, "--card", "A-1"], deps);
    return { code, out };
  }
  const rows = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.specReviewsForCard("A-1");
    } finally {
      s.value.close();
    }
  };
  return { replies, spec, rows };
}

/** One first-round review of a fresh card: the stored verdict and the exit code. */
async function first(reply: Reply) {
  const t = setup();
  t.replies.push(reply);
  const r = await t.spec("d1\n");
  return { verdict: t.rows()[0]?.verdict, code: r.code, out: r.out };
}

const structured = (verdict: unknown, review_text: string) => ({
  ...(verdict === undefined ? {} : { verdict }),
  review_text,
  untagged_slow_criteria: [],
  real_run_criteria: [1],
  long_wait_criteria: [],
});

describe("spec review verdict from the field", () => {
  test("an explicit contradiction has no valid verdict", async () => {
    const a = await first(structured("PASS", "VERDICT: FAIL\nfine"));
    const b = await first(structured("FAIL", "VERDICT: PASS\n- [low] x"));
    const c = await first(structured("FAIL", "no verdict line at all"));
    const d = await first(structured("PASS", "no verdict line at all"));
    expect([a, b, c, d].map((r) => r.verdict)).toEqual(["NONE", "NONE", "FAIL", "PASS"]);
    expect([a, b, c, d].map((r) => r.code)).toEqual([1, 1, 1, 0]);
  });

  test("a missing or bad verdict is stored as no verdict and named", async () => {
    for (const bad of [undefined, "MAYBE", "pass", 1, null]) {
      const r = await first(structured(bad, "VERDICT: PASS\nfine"));
      expect(r.code).toBe(1);
      expect(r.verdict).toBe("NONE");
      expect(r.out).toContain("Invalid structured spec review: verdict");
    }
  });
});

describe("spec review repeat rules with the field", () => {
  test("a PASS field with an open high line stores FAIL; ids stay; unquoted high is low", async () => {
    const t = setup();
    t.replies.push(
      structured("FAIL", "VERDICT: FAIL\n- [high] first problem `old`"),
      structured("PASS", "VERDICT: PASS\n- [open E1] [high] first problem"),
      structured("FAIL", "VERDICT: FAIL\n- [open E1] still\n- [high] brand new, no quote"),
    );
    await t.spec("old\n");
    await t.spec("new\n");
    expect(t.rows()[1]?.verdict).toBe("FAIL");
    expect(t.rows()[1]?.reply).toContain("- [open E1] [high] first problem");
    await t.spec("newer\n");
    const reply = t.rows()[2]?.reply ?? "";
    expect(reply).toContain("- [open E1] [high] still");
    expect(reply).toContain("- [low] brand new, no quote");
    expect(reply).not.toContain("- [high] brand new");
  });
});
