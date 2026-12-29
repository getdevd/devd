import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

const BODY = `# card

## Open decisions

none

## Acceptance criteria

C1 | kind: unit | assert: a unit check, covers: 3.
C2 | kind: post-deploy | actor: verifier | host: hq | output: ~/out.txt | assert: the page shows it. host: hq actor: verifier output: ~/out.txt
C3 | kind: pre-merge | assert: a command check.
C4 | kind: e2e | actor: verifier | host: hq | output: ~/out.txt | assert: the flow works. host: hq actor: verifier output: ~/out.txt
`;

async function findingsOf(body: string): Promise<string[]> {
  const mod = await import("../../../src/pmv/pmv.ts");
  expect(mod.missingEnvironmentFindings).toBeDefined();
  return mod.missingEnvironmentFindings?.(draftRecords(body)) ?? [];
}

describe("missingEnvironmentFindings", () => {
  test("one finding per [post-deploy] or [e2e] criterion, naming its number", async () => {
    const found = await findingsOf(BODY);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain("criterion 2");
    expect(found[1]).toContain("criterion 4");
  });

  test("each finding preserves the observation and names the missing environment with FAIL severity", async () => {
    const found = await findingsOf(BODY);
    expect(found).toHaveLength(2);
    for (const f of found) {
      for (const word of ["Preserve this observation", "pmv_environment"])
        expect(f).toContain(word);
      expect(f).toContain("[high] FAIL");
      expect(f).not.toContain("[pre-merge]");
    }
  });

  test("[pre-merge] and [unit] criteria get no finding", async () => {
    expect(
      await findingsOf(
        "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: pre-merge | assert: b\n",
      ),
    ).toEqual([]);
  });
});

function run(environment: unknown, raw?: string, fromScratch = false) {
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
    raw ??
      JSON.stringify({
        lint: ["true"],
        test: ["true"],
        test_report: "junit.xml",
        ...(environment === undefined ? {} : { pmv_environment: environment }),
      }),
  );
  if (fromScratch) {
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        connections: {},
        projects: { one: { repo: dir } },
      }),
    );
  }
  const spec = join(dir, "spec.md");
  writeFileSync(spec, BODY);
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\nfine", usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let out = "";
  let errText = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: fromScratch ? tempDir() : dir,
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
  return main(
    ["review", "spec", "--card", "A-1", spec, ...(fromScratch ? ["--project", "one"] : [])],
    deps,
  ).then((code) => ({
    code,
    out,
    err: errText,
    prompts: reviewer.prompts,
  }));
}

describe("devd review spec: criteria that need a missing environment", () => {
  test("a selected project reads its environment when invoked from a scratch directory", async () => {
    const r = await run({ name: "hq", installed: true }, undefined, true);
    expect(r.code).toBe(0);
    expect(r.out).toBe("VERDICT: PASS\nfine");
    expect(r.prompts).toHaveLength(1);
    expect(r.prompts[0]).toContain("hq");
  });

  test("a selected project with no environment still fails from a scratch directory", async () => {
    const r = await run(undefined, undefined, true);
    expect(r.code).toBe(1);
    expect(r.out).toContain("criterion 2");
  });

  test("with no pmv_environment the output holds the FAIL findings and the exit is 1", async () => {
    const r = await run(undefined);
    expect(r.code).toBe(1);
    expect(r.out).toStartWith("VERDICT: FAIL");
    expect(r.out).toContain("- [high] FAIL: criterion 2");
    expect(r.out).toContain("- [high] FAIL: criterion 4");
  });

  test("with a web origin set the output is the reviewer's reply", async () => {
    const r = await run({ name: "staging", base_url: "https://s.example.test" });
    expect(r.code).toBe(0);
    expect(r.out).toBe("VERDICT: PASS\nfine");
  });

  test("a repo config that does not parse fails the command and runs no review", async () => {
    const r = await run(undefined, "{not json");
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.prompts).toHaveLength(0);
    expect(r.err).toContain("devd review spec:");
  });
});
