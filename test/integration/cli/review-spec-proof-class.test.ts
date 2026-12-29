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
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

async function review(criterion: string, reply = "VERDICT: PASS\nfine") {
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
      pmv_environment: { name: "staging", base_url: "https://s.example.test" },
    }),
  );
  const spec = join(dir, "spec.md");
  writeFileSync(
    spec,
    `# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\n${criterion}\n`,
  );
  const reviewer = new FakeSpecReviewer(() => ok({ message: reply, usage: USAGE }));
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => "",
  };
  const code = await main(["review", "spec", "--card", "A-1", spec], deps);
  return { code, out, err, reviewerCalls: reviewer.prompts.length, prompts: reviewer.prompts };
}

describe("devd review spec: proof-class tag and host", () => {
  const cases: [string, string, string][] = [
    ["unknown kind", "C1 | kind: foo | assert: check it", 'unknown kind "foo"'],
    [
      "e2e without host",
      "C1 | kind: e2e | actor: verifier | output: ~/o.txt | assert: flow.",
      'needs the field "host"',
    ],
    [
      "e2e without output",
      "C1 | kind: e2e | actor: verifier | host: hq | assert: flow.",
      'needs the field "output"',
    ],
    [
      "post-deploy with a relative output",
      "C1 | kind: post-deploy | actor: verifier | host: hq | output: proofs/x.txt | assert: x.",
      "an output is an absolute path or starts with ~/",
    ],
    [
      "post-deploy with unknown host",
      "C1 | kind: post-deploy | actor: verifier | host: nowhere | output: ~/o | assert: x.",
      "host nowhere",
    ],
  ];
  for (const [name, criterion, finding] of cases) {
    test(`${name}: exits non-zero with its finding, and makes no reviewer call`, async () => {
      const r = await review(criterion);
      expect(r.code).not.toBe(0);
      // The validator's refusal goes to stderr; the host finding is a FAIL verdict on stdout.
      const shown = finding.startsWith("host ") ? r.out : r.err;
      expect(shown.split(finding)).toHaveLength(2);
      if (finding.startsWith("host ")) expect(r.out).toStartWith("VERDICT: FAIL");
      expect(r.reviewerCalls).toBe(0);
    });
  }
});

test("existing review receives entry-point guidance and can return advisory", async () => {
  const r = await review(
    "C1 | kind: unit | assert: Existing local API accepts a JSON body with placedBy.",
    "VERDICT: PASS\n- [low] Existing local API claim lacks evidence; identify its public entry point.",
  );
  expect(r.code).toBe(0);
  expect(r.reviewerCalls).toBe(1);
  expect(JSON.stringify(r.prompts)).toContain("Examine claims that an existing API");
  expect(JSON.stringify(r.prompts)).toContain("absence from inspected source alone is not proof");
  expect(r.out).toContain("[low] Existing local API claim lacks evidence");
});

for (const path of ["~/.devd/proofs/x.txt", "/srv/x.txt"]) {
  test(`post-deploy output ${path} raises no output finding`, async () => {
    const r = await review(
      `C1 | kind: post-deploy | actor: verifier | host: hq | output: ${path} | assert: x.`,
    );
    expect(r.out).not.toContain("output:");
    expect(r.reviewerCalls).toBe(1);
  });
}
