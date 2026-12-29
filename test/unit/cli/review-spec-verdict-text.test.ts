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

describe("spec review verdict from text (controls)", () => {
  test("a text starting VERDICT: PASS stores PASS and VERDICT: FAIL stores FAIL", async () => {
    expect((await first("VERDICT: PASS\nok")).verdict).toBe("PASS");
    expect((await first("VERDICT: FAIL\n- [high] x")).verdict).toBe("FAIL");
  });
});
