import { expect, test } from "bun:test";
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

async function classedActionFindings(text: string): Promise<string[]> {
  const mod = await import("../../../src/pmv/pmv.ts");
  expect(mod.fitFindings).toBeDefined();
  return mod.fitFindings(draftRecords(text));
}

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const FILE = "the saved proof file `~/proof/composer-proof.txt` is the evidence.";
const SHOWS =
  "It lists the public URL and the title of one post and of one carousel. The checker does a read-only GET of each URL: it must return status `200` and its body must hold the title.";

function card(kind: string, pass: string, tools = ""): string {
  return `## No real run\n\nThe change is a pure check.\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: ${kind} | actor: verifier | host: hq | ${tools === "" ? "" : `tools: ${tools} | `}output: ~/proof/composer-proof.txt | assert: ${pass}\n`;
}
const WRITE = card(
  "post-deploy",
  `make one single post and one carousel on staging, then ${FILE} ${SHOWS}`,
  "staging-write",
);
const CONTROL = card("post-deploy", `${FILE} ${SHOWS}`);

test("a write instruction in a classed criterion gets one high finding", async () => {
  const found = await classedActionFindings(WRITE);
  expect(found).toHaveLength(1);
  expect(found[0]).toContain("[high]");
  expect(found[0]).toContain("write");
  expect(
    await classedActionFindings(card("e2e", `Create a post and ${FILE}`, "staging-write")),
  ).toHaveLength(1);
});

test("a read-only criterion and other kinds get no finding", async () => {
  expect(await classedActionFindings(CONTROL)).toEqual([]);
  expect(
    await classedActionFindings(card("pre-merge", `make one post, then ${FILE}`, "staging-write")),
  ).toEqual([]);
  expect(await classedActionFindings(card("unit", `send a post`))).toEqual([]);
});

async function review(text: string): Promise<string> {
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
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const printed: string[] = [];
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
  const path = join(dir, "d.md");
  writeFileSync(path, text);
  await main(["review", "spec", "--card", "A-1", path], deps);
  return printed.join("");
}

test("spec review fails the write card although the model says PASS", async () => {
  const out = await review(WRITE);
  expect(out).toContain("VERDICT: FAIL");
  expect(out).toContain("which that phase lacks");
  const control = await review(CONTROL);
  expect(control).toContain("VERDICT: PASS");
  expect(control).not.toContain("which that phase lacks");
});

test("action words in the text alone are not read: only the declared needs are", async () => {
  expect(
    await classedActionFindings(card("post-deploy", `${FILE} \`make a post\` on staging.`)),
  ).toEqual([]);
  expect(
    await classedActionFindings(card("post-deploy", `${FILE} It lists the ids to update.`)),
  ).toEqual([]);
});
