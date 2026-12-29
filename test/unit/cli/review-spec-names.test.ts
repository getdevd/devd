import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeNameGit } from "../../helpers/fake-name-git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

// Loaded here so a base without the check fails each test by assertion, not by a load error.
const names = await import("../../../src/cli/review-spec-names.ts").catch(() => null);
const spec = await import("../../../src/cli/review-spec.ts").catch(() => null);

const FILES = {
  "src/cli/greet.ts": "export function greetUser() {}\nconst f = '--loud';\n",
  "src/db/schema.sql": "CREATE TABLE usage_event (id INTEGER, cost REAL);\n",
};

async function check(text: string, files: Record<string, string> = FILES) {
  expect(names?.nameCheck).toBeDefined();
  const git = fakeNameGit(files);
  const run = async (args: readonly string[]) => ({ out: git(args), slow: false });
  const r = await names?.nameCheck(text, run);
  if (r === undefined) throw new Error("nameCheck is not exported");
  return r;
}

test("a missing name is a finding with the nearest match and the limit sentence", async () => {
  const r = await check("Goal: edit `src/cli/greet.tsx` and call `greetUsers()`.\n");
  expect(r.missing).toEqual(["src/cli/greet.tsx", "greetUsers()"]);
  expect(r.findings).toHaveLength(2);
  expect(r.findings[0]).toContain("`src/cli/greet.tsx`");
  expect(r.findings[0]).toContain("`src/cli/greet.ts`");
  expect(r.findings[1]).toContain("`greetUser`");
  expect(r.findings[0]).toContain("names are checked for existence only");
});

test("a found path, function and flag give no finding", async () => {
  const r = await check("Edit `src/cli/greet.ts`, use `greetUser()` and `--loud`.\n");
  expect(r.findings).toEqual([]);
  expect(r.found).toEqual(["src/cli/greet.ts", "greetUser()", "--loud"]);
});

test("a Decided line with adds accepts the missing name", async () => {
  const r = await check("D1 | scope: x | reason: adds `newThing_x`.\n");
  expect(r.missing).toEqual(["newThing_x"]);
  expect(r.findings).toEqual([]);
});

test("creates on a criterion line accepts the missing name", async () => {
  const r = await check("1. [pre-merge] The change creates `src/cli/new.ts`.\n");
  expect(r.missing).toEqual(["src/cli/new.ts"]);
  expect(r.findings).toEqual([]);
});

test("a criterion record line that says new file accepts the missing name", async () => {
  const r = await check("C1 | kind: pre-merge | assert: (new file) It holds `src/cli/new.ts`.\n");
  expect(r.missing).toEqual(["src/cli/new.ts"]);
  expect(r.findings).toEqual([]);
});

test("a creating word on a prose line does not accept the name", async () => {
  expect((await check("This adds `src/cli/new.ts`.\n")).findings).toHaveLength(1);
});

test("a flag and a table.column are searched in their own form", async () => {
  const r = await check("Use `--quiet` and `usage_event.price` and `usage_event.cost`.\n");
  expect(r.missing).toEqual(["--quiet", "usage_event.price"]);
  expect(r.found).toEqual(["usage_event.cost"]);
});

test("a missing column names the nearest columns of the schema", async () => {
  const r = await check("Use `usage_event.costs`.\n");
  expect(r.findings[0]).toContain("`usage_event.cost`");
});

test("a slow search skips the check with a notice and no finding", async () => {
  expect(names?.nameCheck).toBeDefined();
  const run = async (args: readonly string[]) =>
    args[0] === "ls-tree" ? { out: null, slow: true } : { out: "main\n", slow: false };
  const r = await names?.nameCheck("Edit `src/cli/missing.ts`.\n", run, 5000);
  expect(r?.skipped).toContain("name check skipped");
  expect(r?.findings).toEqual([]);
});

test("the prompt lists the found and the not found names", async () => {
  const r = await check("Edit `src/cli/greet.ts` and `src/cli/gone.ts`.\n");
  expect(spec?.specPrompt).toBeDefined();
  const prompt = spec?.specPrompt("text", undefined, null, [], false, [], () => [], undefined, r);
  expect(prompt).toContain("found: src/cli/greet.ts.");
  expect(prompt).toContain("not found: src/cli/gone.ts.");
});

async function reviewWith(
  git: (args: readonly string[]) => string | null,
  slow: boolean,
  card: string,
) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  const usage = {
    input_tokens: 1,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 1,
  };
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS\nfine", usage }));
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let printed = "";
  let errs = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: (t) => {
      printed += t;
    },
    err: (t) => {
      errs += t;
    },
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never");
    },
    git: () => async (req) =>
      slow && req.args[0] === "ls-tree"
        ? err("git timed out")
        : ok({ exitCode: 0, stdout: git(req.args) ?? "", stderr: "" }),
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const path = join(dir, "card.md");
  writeFileSync(path, card);
  const code = await main(["review", "spec", "--card", "A-1", path], deps);
  return { code, printed, errs, prompt: reviewer.prompts[0] ?? "" };
}

const CARD =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: covers: 1 edit `src/cli/gone.ts`.\n";

test("review spec fails a missing name and states the limit", async () => {
  const r = await reviewWith(fakeNameGit(FILES), false, CARD);
  expect(r.code).toBe(1);
  expect(r.printed).toContain("VERDICT: FAIL");
  expect(r.printed).toContain("`src/cli/gone.ts`");
  expect(r.printed).toContain("names are checked for existence only");
  expect(r.prompt).toContain("not found: src/cli/gone.ts.");
});

test("review spec prints the notice and adds no finding when the search is slow", async () => {
  const r = await reviewWith(fakeNameGit(FILES), true, CARD);
  expect(r.errs).toContain("name check skipped");
  expect(r.printed).not.toContain("is not found in the default branch");
});
