/**
 * The removal check computes `added-by`: an entry with a `kept-by` text and no `added-by` passes
 * and its prompt fact cites the oldest commit of the name; a wrong `added-by` or no `kept-by`
 * is refused. Fake git, the real `devd review spec` command.
 * Command: bun test test/unit/cli/spec-removal-added-by.test.ts
 */

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { storeDraft } from "../../helpers/spec-draft.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const SHA = "a".repeat(40);
const OLDEST_ID = "b".repeat(40);
const OLDEST = `${OLDEST_ID}\x1fAdd guardX to the pause path\x1fThe guard stops a double pause.\x1e`;

const draft = (tail: string): string =>
  [
    "## Goal",
    "",
    "Take the guard away.",
    "",
    "## Decided",
    "",
    `D1 | scope: any | topic: removes \`guardX\` | reason: the guard is slow${tail}`,
    "",
    "## Open decisions",
    "",
    "none",
    "",
    "## Acceptance criteria",
    "",
    "C1 | kind: unit | assert: the pause path runs without the guard",
    "",
  ].join("\n");

async function review(tail: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const dir = checkoutDir();
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: { p: { repo: dir } } }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\nx", usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const path = join(dir, "draft");
  writeFileSync(path, draft(tail));
  storeDraft(join(home, ".devd", "devd.db"), "A-1", path);
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: dir,
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: () => async (req) => {
      const stdout =
        req.args[0] === "log" ? OLDEST : req.args[0] === "cat-file" ? "commit\n" : `${SHA}\n`;
      return ok({ exitCode: 0, stdout, stderr: "" });
    },
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const code = await main(["review", "spec", path, "--card", "A-1", "--project", "p"], deps);
  return { code, err, prompts: reviewer.prompts };
}

test("no added-by with a kept-by passes and the prompt cites the oldest commit", async () => {
  const r = await review(" | kept-by: the tick still guards the pause");
  expect(r.err).not.toContain("removal-uncited");
  expect(r.prompts).toHaveLength(1);
  expect(r.prompts.join("\n")).toContain(`entry D1 cites commit ${OLDEST_ID}`);
});

test("a wrong added-by is refused with no model call", async () => {
  const r = await review(" | added-by: 1234567 | kept-by: the tick still guards the pause");
  expect(r.code).toBe(1);
  expect(r.err).toContain("does not hold the commit that first wrote");
  expect(r.prompts).toHaveLength(0);
});

test("no kept-by is refused with no model call", async () => {
  const r = await review(` | added-by: ${OLDEST_ID.slice(0, 7)}`);
  expect(r.code).toBe(1);
  expect(r.err).toContain("no `kept-by:` text");
  expect(r.prompts).toHaveLength(0);
});
