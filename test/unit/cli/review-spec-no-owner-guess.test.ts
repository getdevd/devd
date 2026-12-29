import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const CARD = `## Acceptance criteria

C1 | kind: pre-merge | assert: The command prints ok.
   run: run bun scripts/real-run.ts, which needs STRIPE_TEST_KEY
   pass: the output holds ok
`;

// Reviews each draft in turn in one repo; the model replies with `replies[n]`.
async function reviews(
  drafts: string[],
  replies: string[],
  printed: string[] = [],
): Promise<string[]> {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  mkdirSync(join(dir, ".devd"));
  writeFileSync(
    join(dir, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "hq", installed: true },
    }),
  );
  let calls = 0;
  const reviewer = new FakeSpecReviewer(() => {
    const message = replies[calls] ?? "VERDICT: FAIL\n- [high] model";
    calls += 1;
    return ok({ message, usage: USAGE });
  });
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: (t: string) => {
      printed.push(t);
    },
    err: () => {},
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
  for (const [i, text] of drafts.entries()) {
    const path = join(dir, `d${i}.md`);
    writeFileSync(path, text);
    await main(["review", "spec", "--card", "A-1", path], deps);
  }
  return reviewer.prompts;
}

test("spec review does not fail a criterion that cites a credential variable", async () => {
  const printed: string[] = [];
  await reviews([CARD], ["VERDICT: PASS\nfine"], printed);
  const out = printed.join("\n");
  expect(out).toContain("VERDICT:");
  expect(out).not.toContain("needs the credential");
  expect(out).not.toContain("only the owner can give");
});
