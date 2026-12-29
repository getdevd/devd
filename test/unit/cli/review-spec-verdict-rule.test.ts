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
import { storeDraft } from "../../helpers/spec-draft.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

// The rows of the rule stated above `specVerdict`. A disputed and accepted finding is not an
// open line, so its reply has no finding line.
const ROWS: [string, "PASS" | "FAIL", string, "PASS" | "FAIL"][] = [
  ["no finding", "PASS", "VERDICT: PASS\n", "PASS"],
  ["lone open low, said FAIL", "FAIL", "VERDICT: FAIL\n- [low] tidy x\n", "PASS"],
  ["lone open low, said PASS", "PASS", "VERDICT: PASS\n- [low] tidy x\n", "PASS"],
  ["lone open medium, said FAIL", "FAIL", "VERDICT: FAIL\n- [medium] y\n", "FAIL"],
  ["lone open medium, said PASS", "PASS", "VERDICT: PASS\n- [medium] y\n", "FAIL"],
  ["lone open high, said PASS", "PASS", "VERDICT: PASS\n- [high] z\n", "FAIL"],
  ["lone open high, said FAIL", "FAIL", "VERDICT: FAIL\n- [high] z\n", "FAIL"],
  ["disputed and accepted", "PASS", "VERDICT: PASS\n", "PASS"],
  ["carried low", "FAIL", "VERDICT: FAIL\n- [open E1] [low] q\n", "PASS"],
  ["carried medium", "FAIL", "VERDICT: FAIL\n- [open E1] [medium] q\n", "FAIL"],
  ["FAIL with no finding line", "FAIL", "VERDICT: FAIL\n", "FAIL"],
];

type Rule = (said: "PASS" | "FAIL" | null, reply: string) => "PASS" | "FAIL" | null;

/** The rule, loaded inside the test so a base without it fails by assertion. */
async function rule(): Promise<Rule> {
  const mod = await import("../../../src/cli/review-spec.ts");
  const found: Rule | undefined = Reflect.get(mod, "specVerdict");
  expect(found).toBeDefined();
  if (found === undefined) throw new Error("specVerdict is missing");
  return found;
}

/** One `devd review spec` run on a fresh card with a stubbed reviewer: its VERDICT line. */
async function printed(reply: string): Promise<(string | undefined)[]> {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: { p: { repo: join(home, "project") } } }),
  );
  const dir = checkoutDir();
  const reviewer = new FakeSpecReviewer(() => ok({ message: reply, usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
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
      throw new Error("never");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const path = join(dir, "d1");
  writeFileSync(
    path,
    "draft\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
  );
  storeDraft(join(home, ".devd", "devd.db"), "MOX-1", path);
  // Two runs on the same draft, tracker and stored state: the second takes the stored-result path.
  const lines: (string | undefined)[] = [];
  for (let i = 0; i < 2; i++) {
    out = "";
    await main(["review", "spec", path, "--card", "MOX-1"], deps);
    lines.push(out.split("\n").find((l) => l.startsWith("VERDICT:")));
  }
  return lines;
}

describe("spec review verdict rule", () => {
  for (const [name, said, reply, want] of ROWS) {
    test(name, async () => {
      // The command first, so a base without the rule shows the rows that differ.
      const [first, second] = await printed(reply);
      expect(first?.startsWith(`VERDICT: ${want}`)).toBe(true);
      // The same findings on a second fresh card print the same verdict line.
      expect((await printed(reply))[0]).toBe(first);
      // A repeated PASS prints the same verdict; a repeated FAIL is refused and prints none.
      if (want === "PASS") expect(second).toBe(first);
      else expect(second).toBeUndefined();
      const specVerdict = await rule();
      // The verdict step run twice over the same findings gives the stated verdict both times.
      expect(specVerdict(said, reply)).toBe(want);
      expect(specVerdict(said, reply)).toBe(want);
    });
  }
  test("no verdict stays none", async () => {
    const specVerdict = await rule();
    expect(specVerdict(null, "- [low] x\n")).toBeNull();
  });
});
