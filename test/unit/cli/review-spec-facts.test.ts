import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { PmvEnvironment } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const draft =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: covers: 1 a test.\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const hq: PmvEnvironment = { name: "hq", installed: true };
const web: PmvEnvironment = { name: "staging", base_url: "https://s.example.test" };

async function build(envs: PmvEnvironment[]): Promise<string> {
  const mod = await import("../../../src/cli/review-spec.ts").catch(() => null);
  expect(mod?.specPrompt).toBeDefined();
  if (mod?.specPrompt === undefined) throw new Error("specPrompt is not exported");
  return mod.specPrompt(draft, undefined, null, [], false, envs);
}

// Runs `devd review spec` twice in one repo, so the second call is a repeat review.
async function reviews(environment: unknown) {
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
      ...(environment === undefined ? {} : { pmv_environment: environment }),
    }),
  );
  let calls = 0;
  const reviewer = new FakeSpecReviewer(() => {
    calls += 1;
    const message =
      calls === 1
        ? "VERDICT: FAIL\n- [high] pmv_environment is missing from the repo config"
        : "VERDICT: PASS\nfine";
    return ok({ message, usage: USAGE });
  });
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: () => {},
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
  for (const name of ["a.md", "b.md"]) {
    const path = join(dir, name);
    writeFileSync(path, `${draft}\n## Notes\n\n${name}\n`);
    await main(["review", "spec", "--card", "A-1", path], deps);
  }
  return reviewer.prompts;
}

test("a configured installed environment reaches the first and the repeat prompt", async () => {
  const [first, repeat] = await reviews({ name: "hq", installed: true });
  expect(first).toContain("Repo facts (computed by code): pmv_environment: hq (installed: true).");
  expect(repeat).toContain("pmv_environment is missing from the repo config");
  expect(repeat).toContain("Repo facts (computed by code): pmv_environment: hq (installed: true).");
  expect(repeat).toContain("contradicts is superseded");
});

test("a web origin shows installed false; no config entry says none", async () => {
  const [web] = await reviews({ name: "staging", base_url: "https://s.example.test" });
  expect(web).toContain("pmv_environment: staging (installed: false).");
  const [none, repeat] = await reviews(undefined);
  expect(none).toContain("Repo facts (computed by code): pmv_environment: none.");
  expect(repeat).toContain("pmv_environment: none.");
});

test("the facts line names every entry with its flag", async () => {
  const p = await build([hq, web]);
  expect(p).toContain("hq (installed: true), staging (installed: false)");
});
