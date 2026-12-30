/**
 * The real `devd review spec` command with a fake git: a removal entry with no `kept-by` is
 * refused, makes no model call and opens one blocker of the card with the cause
 * "spec-review.removal". The tests that build a real git repo are in the integration tier.
 * Command: bun test test/unit/cli/spec-removal-check.test.ts
 */

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { storeDraft } from "../../helpers/spec-draft.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const SHA = "a".repeat(40);
const OLDEST = `${"b".repeat(40)}\x1fAdd guardX to the pause path\x1fThe guard stops a double pause.\x1e`;
const DRAFT = [
  "## Goal",
  "",
  "Take the guard away.",
  "",
  "## Decided",
  "",
  "D1 | scope: any | topic: removes `guardX` | reason: the guard is slow",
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

test("a removal entry with no kept-by is refused with one typed blocker and no model call", async () => {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const dir = checkoutDir();
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {},
      projects: { p: { repo: dir } },
      // An install with a tech lead: the blocker is held by `tl:p`.
      machines: { a: { slots: 2, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/a"] } } },
    }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\nx", usage: USAGE }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const path = join(dir, "draft");
  writeFileSync(path, DRAFT);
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
  expect(code).toBe(1);
  expect(err).toContain("removal-uncited");
  expect(err).toContain("no `kept-by:` text");
  expect(err).toContain("b".repeat(40));
  expect(reviewer.prompts).toHaveLength(0);
  const s = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!s.ok) throw new Error(s.error.kind);
  const list = s.value.listBlockers({ card: "A-1" });
  s.value.close();
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ owner: "tl:p", cause: "spec-review.removal" });
});
