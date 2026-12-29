import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { fakeSpecGit } from "../../helpers/fake-spec-git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const draft =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

type Reply = "pass" | "error" | "throw";

function setup(
  opts: { reply?: Reply; fetchFails?: boolean; reads?: boolean; second?: boolean } = {},
) {
  const { reply = "pass", fetchFails = false, reads = true, second = false } = opts;
  const root = tempDir();
  const home = join(root, "home");
  mkdirSync(join(home, ".devd"), { recursive: true });
  const cwd = join(root, "stale");
  const other = join(root, "second");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  mkdirSync(other);
  const projects = second ? { p: { repo: cwd, repos: { second: { path: other } } } } : {};
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ connections: {}, projects }));
  const git = fakeSpecGit(
    { [cwd]: { "F.txt": "new\n" }, [other]: { "G.txt": "g\n" } },
    fetchFails ? [cwd] : [],
  );
  const seen: { dir: string; hasF: boolean; hasG: boolean; hasBase: boolean }[] = [];
  const reviewer = new FakeSpecReviewer(() => {
    const dir = reviewer.optionsGiven.at(-1)?.checkout ?? "";
    seen.push({
      dir,
      hasF: existsSync(join(dir, second ? "p" : "", "F.txt")),
      hasBase: existsSync(join(dir, "base.txt")),
      hasG: existsSync(join(dir, "second", "G.txt")),
    });
    if (reply === "throw") throw new Error("boom");
    return reply === "error"
      ? err({ kind: "no-message", detail: "no", usage: null })
      : ok({ message: "VERDICT: PASS\nfine", usage: USAGE });
  });
  reviewer.readsCheckout = reads;
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const errs: string[] = [];
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd,
    out: () => {},
    err: (s) => errs.push(s),
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never starts a session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("never ships");
    },
    specGitExec: git.exec,
    readStdin: async () => "",
  };
  const path = join(root, "card.md");
  writeFileSync(path, `# card\n\n${draft}`);
  const review = () =>
    main(["review", "spec", "--card", "A-1", path, ...(second ? ["--project", "p"] : [])], deps);
  const rows = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!s.ok) return [];
    try {
      return s.value.specReviewsForCard("A-1");
    } finally {
      s.value.close();
    }
  };
  return { reviewer, seen, errs, review, rows, fetches: git.fetches, cwd };
}

test("the reviewer reads the fresh checkout, not the stale cwd", async () => {
  const t = setup();
  expect(await t.review()).toBe(0);
  expect(t.seen).toHaveLength(1);
  expect(t.seen[0]?.dir).not.toBe(t.cwd);
  expect(t.seen[0]?.hasF).toBe(true);
  expect(t.seen[0]?.hasBase).toBe(false);
  expect(t.fetches).toEqual([t.cwd]);
});

test("a project with a second repo gets each repo at <key>/", async () => {
  const t = setup({ second: true });
  expect(await t.review()).toBe(0);
  expect(t.seen[0]?.hasF).toBe(true);
  expect(t.seen[0]?.hasG).toBe(true);
  expect(t.fetches).toHaveLength(2);
});

test("a failed fetch refuses the review: no reviewer call, no round row", async () => {
  const t = setup({ fetchFails: true });
  expect(await t.review()).not.toBe(0);
  expect(t.errs.join("")).toContain("git fetch origin failed");
  expect(t.reviewer.optionsGiven).toHaveLength(0);
  expect(t.rows()).toHaveLength(0);
});

const replies: Reply[] = ["pass", "error", "throw"];
for (const reply of replies) {
  test(`the checkout is removed after a reviewer ${reply}`, async () => {
    const t = setup({ reply });
    await t.review().catch(() => 1);
    expect(t.seen).toHaveLength(1);
    const dir = t.seen[0]?.dir ?? "";
    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);
  });
}

test("a reviewer that does not read a checkout makes no checkout", async () => {
  const t = setup({ reads: false });
  expect(await t.review()).toBe(0);
  expect(t.fetches).toHaveLength(0);
  expect(t.reviewer.optionsGiven[0]?.checkout).toBeUndefined();
});
