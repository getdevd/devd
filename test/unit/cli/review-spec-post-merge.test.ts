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

const withCommand =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: post-merge | assert: it works on main: `bun test x.ts`.\n   pass: exit code 0\n\n## No real run\n\nThe card only checks main after the merge.\n";
const noCommand =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: fine.\nC2 | kind: post-merge | assert: the log holds a line.\n   pass: the line is there\n";
const slow =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: post-merge | tools: browser | assert: the page shows it.\n   tools: browser\n   pass: the text is visible\n";
const needsApi =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: post-merge | tools: live-post | assert: one normal post made by an agent through the API.\n   tools: live-post\n   pass: capture_complete is set\n";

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

describe("devd review spec: [post-merge] criteria", () => {
  test("a criterion that lists a command adds no finding to the reviewer's PASS", async () => {
    const r = await run(withCommand);
    expect(r.code).toBe(0);
    expect(r.out).toBe("VERDICT: PASS\nfine");
  });

  test("a criterion with a pass: result and no command adds no finding", async () => {
    const r = await run(noCommand);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("lists no command");
  });

  test("a criterion that needs a browser fails and says to tag it another way", async () => {
    const r = await run(slow);
    expect(r.code).toBe(1);
    expect(r.out).toContain("phases that have them");
  });

  test("a criterion that needs an API call fails and says to tag it another way", async () => {
    const r = await run(needsApi);
    expect(r.code).toBe(1);
    expect(r.out).toContain("phases that have them");
  });
});
