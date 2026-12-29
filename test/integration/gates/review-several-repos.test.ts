import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Two repos of 4 setup children each; a review of two repos reads the ids (3 per repo) and
// the change (about 9 per repo); the tests make at most 3 review calls: 8 + 3 * 24 = 80.
setDefaultTimeout(budget({ git: 80 }));

const own = () => lastingTempDir("devd-review-repos-", () => {});

const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};

const USAGE = { input_tokens: 9, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 5 };
const PASS = { message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: USAGE };

const Out = z.looseObject({
  outcome: z.string(),
  reason: z.string().optional(),
  base_commit: z.string().optional(),
  head_tree: z.string().optional(),
  verdict: z.string().optional(),
});

/** The documented key digest: the sha1 hex of the lines `<repo_key> <id>\n`, in position order. */
function digest(lines: readonly (readonly [string, string])[]): string {
  return createHash("sha1")
    .update(lines.map(([key, id]) => `${key} ${id}\n`).join(""))
    .digest("hex");
}

/** A repo on the branch `work` with one commit that changes `same.ts` and adds `only`. */
async function repoWith(only: string, text: string) {
  const repo = await GitRepo.create({ "same.ts": "export const v = 0;\n" }, own());
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("same.ts", `export const v = "${text}";\n`);
  repo.write(only, `${text}\n`);
  await repo.commitAll(`change ${text}`);
  return repo;
}

async function ids(repo: GitRepo) {
  return {
    base: await repo.git(["merge-base", "main", "HEAD"]),
    tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
  };
}

/**
 * Card A-1 with the worktrees of `keys` recorded on HQ; the membership is `keys` when given.
 * With `same`, repo b has the base and the tree of repo a.
 */
async function setup(keys: readonly ("a" | "b")[], same = false) {
  const home = own();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "review", name: "In Review" },
  ]);
  tracker.put("A-1", "Todo", "Change v", "v holds the text of its repo.");
  const { factory } = fakeFactory({ one: tracker });
  const repos = {
    a: await repoWith("a-only.txt", "from-a"),
    b: same ? await repoWith("a-only.txt", "from-a") : await repoWith("b-only.txt", "from-b"),
  };
  const reviewer = new FakeReviewer(() => ok(PASS));
  const clock = new SupervisedClock(1_000);
  const dbPath = join(home, ".devd", "devd.db");
  function withStore<T>(fn: (store: Store) => T): T {
    const store = Store.open(dbPath, new FakeClock(700));
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return fn(store.value);
    } finally {
      store.value.close();
    }
  }
  withStore((s) => {
    if (keys.length > 0) {
      const set = s.setCardRepos(
        "A-1",
        keys.map((k) => ({ repo_key: k, clone_root: repos[k].dir })),
      );
      if (!set.ok) throw new Error(set.error.kind);
    }
    for (const k of keys)
      s.recordWorktree({
        card_id: "A-1",
        machine: "hq",
        path: repos[k].dir,
        branch: "work",
        created_at: 1,
        repo_key: k,
      });
  });
  /** Stores a PASS verify of `stage` for HEAD of the repo, under `repoKey`. */
  async function verified(k: "a" | "b", repoKey: string, stage: "static" | "full" = "static") {
    const { base, tree } = await ids(repos[k]);
    const result = VerifyResult.parse({
      card_id: "A-1",
      base_commit: base,
      head_commit: base,
      tree_id: tree,
      passed: true,
      error_code: null,
      detail: null,
      class: "fix_check",
      reason: null,
      fix_check: null,
      base_outcomes: null,
      head_outcomes: null,
      attempt: 1,
      duration_ms: 10,
      verified_at: 500,
    });
    withStore((s) =>
      s.putVerification(
        {
          card_id: CardId.parse("A-1"),
          base_commit: base,
          tree_id: tree,
          passed: true,
          verified_at: 500,
          result,
        },
        stage,
        repoKey,
      ),
    );
  }
  async function review(extra: readonly string[] = []) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      cwd: repos.a.dir,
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
    const code = await main(
      ["review", "--card", "A-1", "--project", "p1", "--json", ...extra],
      deps,
    );
    // A refusal before the review starts prints no JSON.
    const json = out === "" ? Out.parse({ outcome: "none" }) : Out.parse(JSON.parse(out));
    return { code, out, err: errText, json };
  }
  /** The key of the union of both repos, as the design documents it. */
  async function unionKey() {
    const a = await ids(repos.a);
    const b = await ids(repos.b);
    return {
      base: digest([
        ["a", a.base],
        ["b", b.base],
      ]),
      tree: digest([
        ["a", a.tree],
        ["b", b.tree],
      ]),
    };
  }
  return { repos, reviewer, review, verified, unionKey, withStore };
}

describe("devd review of a card of one repo", () => {
  const memberships: readonly (readonly "a"[])[] = [[], ["a"]];
  for (const keys of memberships) {
    test(`membership of ${keys.length}: the key is the repo's own and no path has a prefix`, async () => {
      const t = await setup(keys);
      await t.verified("a", "");
      const res = await t.review();
      const { base, tree } = await ids(t.repos.a);
      expect(res.json).toMatchObject({
        outcome: "verdict",
        verdict: "PASS",
        base_commit: base,
        head_tree: tree,
      });
      const [prompt = ""] = t.reviewer.prompts;
      expect(t.reviewer.prompts).toHaveLength(1);
      expect(prompt).toContain("diff --git a/same.ts b/same.ts");
      expect(prompt).toContain("### same.ts\n");
      expect(prompt).toContain(`## Diff (base ${base} to HEAD)`);
      expect(prompt).not.toContain("a/a/");
      expect(prompt).not.toContain("from-b");
    });
  }
});

describe("devd review of a card of two repos", () => {
  test("one reviewer call and one verdict with the combined key; both diffs with prefixed paths", async () => {
    const t = await setup(["a", "b"]);
    await t.verified("a", "a");
    await t.verified("b", "b");
    const res = await t.review();
    const key = await t.unionKey();
    expect(res.json).toMatchObject({
      outcome: "verdict",
      verdict: "PASS",
      base_commit: key.base,
      head_tree: key.tree,
    });
    expect(t.reviewer.prompts).toHaveLength(1);
    const [prompt = ""] = t.reviewer.prompts;
    // The same path in both repos is two files, in the diff and in the inlined code.
    for (const text of [
      "diff --git a/a/same.ts b/a/same.ts",
      "diff --git a/b/same.ts b/b/same.ts",
      "diff --git a/a/a-only.txt b/a/a-only.txt",
      "diff --git a/b/b-only.txt b/b/b-only.txt",
      "### a/a-only.txt\n",
      "### b/b-only.txt\n",
    ])
      expect(prompt).toContain(text);
    expect(prompt).toMatch(/### a\/same\.ts\n+```\nexport const v = "from-a";/);
    expect(prompt).toMatch(/### b\/same\.ts\n+```\nexport const v = "from-b";/);
    expect(prompt).not.toContain("### same.ts");
    expect(prompt.indexOf("a/a/same.ts")).toBeLessThan(prompt.indexOf("a/b/same.ts"));
    expect(
      t.withStore((s) => ({
        passed: s.reviewPassed("A-1", key.base, key.tree),
        rows: s.reviewVerdictsForCard("A-1").map((r) => [r.base_commit, r.head_tree, r.verdict]),
      })),
    ).toEqual({ passed: true, rows: [[key.base, key.tree, "PASS"]] });
  });

  const each: readonly ("a" | "b")[] = ["a", "b"];
  for (const missing of each) {
    test(`no PASS static verify in repo ${missing}: refused, names the repo, no reviewer call`, async () => {
      const t = await setup(["a", "b"]);
      await t.verified(missing === "a" ? "b" : "a", missing === "a" ? "b" : "a");
      // A PASS of the same repo under the one-repo key does not count for the named repo.
      await t.verified(missing, "");
      const res = await t.review();
      const own = await ids(t.repos[missing]);
      expect(res.json).toMatchObject({
        outcome: "refused",
        reason: "no-verify-pass",
        base_commit: own.base,
        head_tree: own.tree,
      });
      expect(res.out).toContain(`no PASS devd verify result for repo ${missing}, base `);
      expect(t.reviewer.prompts).toHaveLength(0);
    });
  }

  test("the same base and tree in both repos: the results of repo a are not results of repo b", async () => {
    const t = await setup(["a", "b"], true);
    expect(await ids(t.repos.b)).toEqual(await ids(t.repos.a));
    await t.verified("a", "a");
    await t.verified("a", "a", "full");
    const res = await t.review();
    expect(res.json).toMatchObject({ outcome: "refused", reason: "no-verify-pass" });
    expect(res.out).toContain("no PASS devd verify result for repo b, base ");
    expect(t.reviewer.prompts).toHaveLength(0);
    // The control: with the result of repo b, the same call reviews.
    await t.verified("b", "b");
    expect((await t.review()).json.verdict).toBe("PASS");
  });

  test("a commit in the second repo after a PASS: the new key has no PASS", async () => {
    const t = await setup(["a", "b"]);
    await t.verified("a", "a");
    await t.verified("b", "b");
    expect((await t.review()).json.verdict).toBe("PASS");
    const before = await t.unionKey();
    t.repos.b.write("b-only.txt", "later\n");
    await t.repos.b.commitAll("a later change in b");
    const after = await t.unionKey();
    expect(after.base).toBe(before.base);
    expect(after.tree).not.toBe(before.tree);
    expect(
      t.withStore((s) => [
        s.reviewPassed("A-1", before.base, before.tree),
        s.reviewPassed("A-1", after.base, after.tree),
      ]),
    ).toEqual([true, false]);
    // The next review is refused until repo b has a verify of its new tree.
    const next = await t.review();
    expect(next.json).toMatchObject({ outcome: "refused", reason: "no-verify-pass" });
    expect(next.out).toContain("for repo b, base ");
  });

  test("--base: refused as usage, no reviewer call and no verdict; a card of one repo takes it", async () => {
    const t = await setup(["a", "b"]);
    await t.verified("a", "a");
    await t.verified("b", "b");
    const res = await t.review(["--base", "main"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("--base does not apply to A-1, a card of several repos");
    expect(t.reviewer.prompts).toHaveLength(0);
    expect(t.withStore((s) => s.reviewVerdictsForCard("A-1"))).toEqual([]);
    const one = await setup(["a"]);
    await one.verified("a", "");
    expect((await one.review(["--base", "main"])).json.verdict).toBe("PASS");
  });

  test("a repo of the card with no worktree: refused before any reviewer call", async () => {
    const t = await setup(["a", "b"]);
    t.withStore((s) => s.deleteWorktree("A-1", "hq", "b"));
    const res = await t.review();
    expect(res.code).not.toBe(0);
    expect(`${res.out}${res.err}`).toContain("A-1 has no worktree for repo b on hq");
    expect(t.reviewer.prompts).toHaveLength(0);
  });
});
