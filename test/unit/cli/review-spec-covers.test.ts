import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { withEnvironmentFindings } from "../../../src/cli/review-spec.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { criterionRecord } from "../../helpers/criteria.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const ROOT = join(import.meta.dir, "../../..");
const PASS = "VERDICT: PASS\nfine";

const card = (...criteria: string[]) =>
  `# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\n${criteria.map((c, i) => criterionRecord(i + 1, c)).join("\n")}\n`;

// Runs `devd review spec` on the text. The reviewer replies PASS and lists `slow` as untagged
// slow criteria, so each finding in the output comes from the code checks.
async function review(body: string, slow: number[] = []) {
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
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const spec = join(dir, "spec.md");
  writeFileSync(spec, body);
  const structured = {
    verdict: "PASS",
    review_text: PASS,
    untagged_slow_criteria: slow,
    real_run_criteria: [1],
    long_wait_criteria: [],
  };
  const reviewer = new FakeReviewer(() => ok({ message: PASS, usage: USAGE, structured }));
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
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  };
  const code = await main(["review", "spec", "--card", "A-1", spec], deps);
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!store.ok) throw new Error("store failed to open");
  const rows = store.value.specReviewsForCard("A-1");
  store.value.close();
  const findings = out.split("\n").filter((l) => l.startsWith("- ["));
  return { code, out, findings, verdict: rows.at(-1)?.verdict };
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe("devd review spec: a [pre-merge] criterion needs no covering criterion", () => {
  test("a [pre-merge] criterion with no covers text passes with a PASS reply", async () => {
    const r = await review(card("[unit] a", "[pre-merge] b"));
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("VERDICT: PASS");
    expect(r.findings).toEqual([]);
    expect(r.out).not.toContain("covers");
    expect(r.verdict).toBe("PASS");
  });

  test("an untagged slow criterion still fails, and its finding does not ask for covers", async () => {
    const r = await review(card("[unit] a", "[unit] b", "[unit] c"), [3]);
    expect(r.code).toBe(1);
    expect(r.out).toStartWith("VERDICT: FAIL");
    expect(r.verdict).toBe("FAIL");
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toContain("criterion 3 is slow");
    expect(r.findings[0]).toEndWith("and has no [pre-merge] tag. Tag it [pre-merge].");
    expect(r.out).not.toContain("covers");
  });

  test("a [post-merge] full suite still fails, and its finding does not ask for covers", async () => {
    const r = await review(card("[unit] a", "[post-merge] all pass.\n   run: `bun test`"));
    expect(r.code).toBe(1);
    expect(r.verdict).toBe("FAIL");
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toContain("criterion 2 is tagged [post-merge] and runs the full test");
    expect(r.findings[0]).toEndWith(
      "cannot finish inside the pmv deadline. Tag it [pre-merge], or name a narrower command. (code check)",
    );
    expect(r.out).not.toContain("covers");
  });

  test("covers text in a criterion changes no code-check finding", async () => {
    const criteria = (first: string) =>
      card(
        first,
        "[post-merge] b tools: browser",
        "[pre-merge] c",
        "[post-merge] e.\n   run: `bun test`",
      );
    const plain = criteria("[unit] a");
    const tagged = criteria("[unit] a covers: 3");
    const direct = withEnvironmentFindings(PASS, plain, undefined, []);
    expect(direct).toContain("criterion 2 is tagged [post-merge] but needs network");
    expect(withEnvironmentFindings(PASS, tagged, undefined, [])).toBe(direct);
    const [a, b] = [await review(plain, [1]), await review(tagged, [1])];
    expect(a.findings.length).toBeGreaterThan(0);
    expect(b.findings).toEqual(a.findings);
    expect(b.code).toBe(a.code);
    expect(b.verdict).toBe(a.verdict);
    const clean = await review(card("[unit] a covers: 3", "[unit] b", "[pre-merge] c"));
    expect(clean.code).toBe(0);
    expect(clean.findings).toEqual([]);
  });

  test("a slow gate criterion tagged [pre-merge] passes with no added criterion", async () => {
    const draft = card(
      "[unit] a",
      "[unit] b",
      "[unit] c",
      "[unit] d",
      "[unit] e",
      "[pre-merge] `bun run lint`, typecheck and the test suite pass.",
    );
    for (const slow of [[], [6]]) {
      const r = await review(draft, slow);
      expect(r.code).toBe(0);
      expect(r.findings).toEqual([]);
      expect(r.verdict).toBe("PASS");
    }
  });
});

describe("the covers rule is gone from the source and the EM role", () => {
  test("src holds none of its symbols", () => {
    const symbol = /\b(isRunnableCheck|uncoveredPreMergeFindings|COVERS|RUNNABLE_TAG)\b/;
    const files = sourceFiles(join(ROOT, "src"));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => symbol.test(readFileSync(f, "utf8")))).toEqual([]);
  });

  test("roles/em-reference.md does not ask for a covers criterion", () => {
    const em = readFileSync(join(ROOT, "roles/em-reference.md"), "utf8");
    expect(em).toContain("untagged_slow_criteria");
    expect(em).not.toContain("covers: N");
  });
});
