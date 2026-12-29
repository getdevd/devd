import { describe, expect, test } from "bun:test";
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

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer(() =>
    ok({ message: replies.shift() ?? "VERDICT: PASS", usage: USAGE }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let n = 0;
  async function spec(draft: string) {
    n += 1;
    const path = join(dir, `draft-${n}`);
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
  return { replies, spec };
}

describe("spec review prints the stored verdict first", () => {
  test("a low-only failing repeat review prints the stored pass", async () => {
    const t = setup();
    t.replies.push("VERDICT: FAIL\n- [high] first");
    await t.spec("a\nb\n");
    t.replies.push("VERDICT: FAIL\n- [low] wording");
    const r = await t.spec("a\nB\n");
    const lines = r.out.split("\n");
    expect(r.code).toBe(0);
    expect(lines[0]).toBe("VERDICT: PASS (stored result)");
  });

  test("a repeat review with a backed high prints FAIL for either incoming verdict", async () => {
    for (const said of ["FAIL", "PASS"]) {
      const t = setup();
      t.replies.push("VERDICT: FAIL\n- [high] first");
      await t.spec("a\nb\n");
      t.replies.push(`VERDICT: ${said}\n- [high] bad \`B\``);
      const r = await t.spec("a\nB\n");
      expect(r.code).toBe(1);
      expect(r.out.split("\n")[0]).toBe(
        said === "FAIL" ? "VERDICT: FAIL" : "VERDICT: FAIL (stored result)",
      );
    }
  });

  test("equal verdicts print the reply unchanged", async () => {
    const t = setup();
    t.replies.push("VERDICT: FAIL\n- [high] first");
    const r = await t.spec("a\nb\n");
    expect(r.out).toBe("VERDICT: FAIL\n- [high] first");
  });
});
