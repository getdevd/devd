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

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

function run(body: string) {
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
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\nfine", usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let out = "";
  let errText = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      errText += t;
    },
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
  return main(["review", "spec", "--card", "A-1", spec], deps).then((code) => ({
    code,
    out,
    err: errText,
    prompts: reviewer.prompts,
  }));
}

const PASS = "VERDICT: PASS\nfine";
const load = async () => {
  const mod = await import("../../../src/cli/review-spec-slow.ts");
  const fn = "withFullSuiteFindings" in mod ? mod.withFullSuiteFindings : undefined;
  expect(fn).toBeDefined();
  if (fn === undefined) throw new Error("withFullSuiteFindings is missing");
  return fn;
};
const card = (line: string) => `## Open decisions\n\nnone\n\n## Acceptance criteria\n\n${line}\n`;

describe("withFullSuiteFindings", () => {
  test("a post-merge test-run.sh --all gets a high finding and FAIL", async () => {
    const withFullSuiteFindings = await load();
    const out = withFullSuiteFindings(
      PASS,
      card("C1 | kind: post-merge | run: `bash scripts/test-run.sh --all` | assert: all pass."),
    );
    expect(out).toStartWith("VERDICT: FAIL");
    expect(out).toContain("- [high] FAIL: criterion 1 is tagged [post-merge] and runs the full");
  });

  test("a post-merge bun test with no path gets the finding", async () => {
    const withFullSuiteFindings = await load();
    const out = withFullSuiteFindings(
      PASS,
      card("C1 | kind: post-merge | run: `bun test` | assert: all pass."),
    );
    expect(out).toStartWith("VERDICT: FAIL");
    expect(out).toContain("criterion 1");
  });

  test("one named test file and a pre-merge full gate get no finding", async () => {
    const withFullSuiteFindings = await load();
    const text = `## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: post-merge | assert: it works: \`bun test test/a.test.ts\`.\nC2 | kind: pre-merge | assert: the full gate passes.\n`;
    expect(withFullSuiteFindings(PASS, text)).toBe(PASS);
  });

  test("a bun test option value is not a path, so the review fails the card", async () => {
    const fn = await load();
    const out = fn(
      PASS,
      card("C1 | kind: post-merge | run: `bun test --timeout 5000` | assert: all pass."),
    );
    expect(out).toStartWith("VERDICT: FAIL");
  });

  test("a PASS line with trailing spaces still becomes FAIL", async () => {
    const fn = await load();
    const out = fn(
      "VERDICT: PASS  \nfine",
      card("C1 | kind: post-merge | run: `bun test` | assert: all pass."),
    );
    expect(out).toStartWith("VERDICT: FAIL");
  });

  test("devd review spec fails a passing model reply for a full-suite post-merge criterion", async () => {
    const r = await run(
      card("C1 | kind: post-merge | run: `bash scripts/test-run.sh --all` | assert: all pass."),
    );
    expect(r.code).toBe(1);
    expect(r.out).toStartWith("VERDICT: FAIL");
    expect(r.out).toContain("criterion 1 is tagged [post-merge] and runs the full");
  });

  test("bun test followed by a shell separator is still a full-suite run", async () => {
    const fn = await load();
    const out = fn(
      PASS,
      card("C1 | kind: post-merge | run: `bun test && echo test/a.test.ts` | assert: all pass."),
    );
    expect(out).toStartWith("VERDICT: FAIL");
  });

  test("a PASS verdict line after introductory text becomes FAIL", async () => {
    const fn = await load();
    const out = fn(
      "Review:\nVERDICT: PASS\nfine",
      card("C1 | kind: post-merge | run: `bun test` | assert: all."),
    );
    expect(out).toContain("VERDICT: FAIL");
    expect(out).not.toContain("VERDICT: PASS");
  });

  test("a separator attached to the last word keeps the text before it", async () => {
    const fn = await load();
    const out = fn(
      PASS,
      card(
        "C1 | kind: post-merge | run: `bash scripts/test-run.sh --all; echo done` | assert: all.",
      ),
    );
    expect(out).toStartWith("VERDICT: FAIL");
    const out2 = fn(
      PASS,
      card("C1 | kind: post-merge | run: `bun test;echo test/a.test.ts` | assert: all."),
    );
    expect(out2).toStartWith("VERDICT: FAIL");
  });

  test("a separator inside a quoted argument does not end the command", async () => {
    const fn = await load();
    const text = card(
      "C1 | kind: post-merge | run: `bun test -t 'a;b' test/a.test.ts` | assert: one file.",
    );
    expect(fn(PASS, text)).toBe(PASS);
  });
});
