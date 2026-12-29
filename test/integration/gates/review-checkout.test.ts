/**
 * `devd review` gives a reviewer that reads a checkout a new checkout of the reviewed commit:
 * only committed files, symlinks as plain files, one directory per repo for a card of several
 * repos, nothing written to the reviewed repo, and the checkout removed however the call ends.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { makeCheckout } from "../../../src/gates/review/checkout.ts";
import type {
  Reviewer,
  ReviewerError,
  ReviewerReply,
  ReviewOptions,
} from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GIT_MS, GitRepo } from "../../helpers/git-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir, tempDir } from "../../helpers/tmp.ts";

// Per test: two repos of 4 setup children, 3 review calls of about 12 children each for the key,
// the change and the checkout of each repo, and 8 inspection children per call: 8 + 3 * 20 = 68.
setDefaultTimeout(budget({ git: 70 }));

const own = () => lastingTempDir("devd-review-checkout-test-", () => {});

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

const COMMITTED = "export const v = 1;\n";
const OUTSIDE = "OUTSIDE_7c1e";

/** Runs git in `dir`; its trimmed stdout. */
async function gitIn(dir: string, args: readonly string[]): Promise<string> {
  const res = await exec({
    cmd: "git",
    args: [...args],
    purpose: "test: git in a review checkout",
    timeoutMs: GIT_MS,
    cwd: dir,
    env: childEnv(dir),
  });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** What the reviewer saw in its checkout during the call. */
type Seen = {
  readonly dir: string;
  readonly prompt: string;
  readonly heads: Record<string, string>;
  readonly listed: readonly string[];
  readonly missing: readonly string[];
  readonly committed: string | null;
  readonly envThere: boolean;
  readonly leakIsLink: boolean | null;
  readonly leakText: string | null;
};

/** The paths the prompt lists under its changed-files heading. */
function listedPaths(prompt: string): string[] {
  const section = prompt.split("## Changed files at HEAD\n\n")[1] ?? "";
  return section
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2));
}

/** A reviewer that reads a checkout, inspects it during the call, then ends as `ending`. */
class Inspector implements Reviewer {
  readonly model = "m";
  readonly readsCheckout = true;
  readonly seen: Seen[] = [];
  ending: "pass" | "timeout" | "throw" = "pass";
  /** The repo keys to read HEAD of; "" is the checkout itself. */
  keys: readonly string[] = [""];

  async review(
    prompt: string,
    options?: ReviewOptions,
  ): Promise<Result<ReviewerReply, ReviewerError>> {
    const dir = options?.checkout;
    if (dir === undefined) throw new Error("the reviewer was given no checkout");
    const heads: Record<string, string> = {};
    for (const k of this.keys) heads[k] = await gitIn(join(dir, k), ["rev-parse", "HEAD"]);
    const listed = listedPaths(prompt);
    const leak = join(dir, "leak");
    const committed = join(dir, "src", "a.ts");
    this.seen.push({
      dir,
      prompt,
      heads,
      listed,
      missing: listed.filter((p) => !existsSync(join(dir, p))),
      committed: existsSync(committed) ? readFileSync(committed, "utf8") : null,
      envThere: existsSync(join(dir, ".env")),
      leakIsLink: existsSync(leak) ? lstatSync(leak).isSymbolicLink() : null,
      leakText: existsSync(leak) ? readFileSync(leak, "utf8") : null,
    });
    if (this.ending === "throw") throw new Error("the reviewer failed");
    if (this.ending === "timeout")
      return err({ kind: "timed-out", detail: "no answer", usage: null, tool_calls: 3 });
    return ok({
      message: "",
      usage: null,
      structured: { verdict: "PASS", findings: [] },
      tool_calls: 3,
    });
  }
}

async function headIds(repo: GitRepo) {
  return {
    base: await repo.git(["merge-base", "main", "HEAD"]),
    head: await repo.git(["rev-parse", "HEAD"]),
    tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
  };
}

/** Card A-1 on the repos of `keys` (none: one repo `main` that is the command's directory). */
async function setup(keys: readonly string[]) {
  const home = own();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put(
    "A-1",
    "Todo",
    "Set v",
    "v is 1.\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: v is 1\n",
  );
  const { factory } = fakeFactory({ one: tracker });
  const names = keys.length === 0 ? ["main"] : keys;
  const repos: Record<string, GitRepo> = {};
  for (const [i, name] of names.entries()) {
    const repo = await GitRepo.create({ "src/a.ts": "export const v = 0;\n" }, own());
    await repo.git(["checkout", "-q", "-b", "work"]);
    repo.write("src/a.ts", COMMITTED);
    repo.write(`src/${name}.ts`, `export const name = "${name}";\n`);
    // A second commit in one repo, so the parts are at commits of different histories.
    if (i === 1) {
      await repo.commitAll("first");
      repo.write("src/more.ts", "export const more = 1;\n");
    }
    await repo.commitAll(`change ${name}`);
    repos[name] = repo;
  }
  const reviewer = new Inspector();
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
    if (keys.length === 0) return;
    const set = s.setCardRepos(
      "A-1",
      keys.map((k) => ({ repo_key: k, clone_root: repos[k]?.dir ?? "" })),
    );
    if (!set.ok) throw new Error(set.error.kind);
    for (const k of keys)
      s.recordWorktree({
        card_id: "A-1",
        machine: "hq",
        path: repos[k]?.dir ?? "",
        branch: "work",
        created_at: 1,
        repo_key: k,
      });
  });
  /** Stores a PASS static verify of HEAD of each repo. */
  async function verified() {
    for (const name of names) {
      const repo = repos[name];
      if (repo === undefined) throw new Error(name);
      const { base, tree } = await headIds(repo);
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
          "static",
          keys.length === 0 ? "" : name,
        ),
      );
    }
  }
  async function review() {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      cwd: repos[names[0] ?? ""]?.dir ?? "",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => reviewer,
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
    let thrown: unknown = null;
    let code: number | null = null;
    try {
      code = await main(["review", "--card", "A-1", "--project", "p1", "--json"], deps);
    } catch (e) {
      thrown = e;
    }
    return { code, out, err: errText, thrown };
  }
  const events = (kind: string) => withStore((s) => s.eventsOfKind(kind));
  return { repos, reviewer, review, verified, events };
}

/** What the reviewed repo holds that a checkout must not change. */
async function repoState(repo: GitRepo) {
  return {
    refs: await repo.git(["for-each-ref"]),
    worktrees: await repo.git(["worktree", "list", "--porcelain"]),
    config: await repo.git(["config", "--list", "--local"]),
    status: await repo.git(["status", "--porcelain"]),
  };
}

describe("the checkout of a one-repo card", () => {
  test("holds the committed tree at the reviewed commit, no untracked file and no symlink, and is removed", async () => {
    const t = await setup([]);
    const repo = t.repos.main;
    if (repo === undefined) throw new Error("no repo");
    const outside = join(tempDir(), "outside.txt");
    writeFileSync(outside, `${OUTSIDE}\n`);
    symlinkSync(outside, join(repo.dir, "leak"));
    await repo.commitAll("add the link");
    // The card worktree differs from the commit: an uncommitted edit and an untracked file.
    repo.write("src/a.ts", "export const v = 2; // uncommitted\n");
    repo.write(".env", "SECRET=1\n");
    await t.verified();
    const reviewed = (await headIds(repo)).head;
    const before = await repoState(repo);

    const res = await t.review();

    expect(res.thrown).toBeNull();
    expect(JSON.parse(res.out)).toMatchObject({ outcome: "verdict", verdict: "PASS" });
    const [seen] = t.reviewer.seen;
    if (seen === undefined) throw new Error("the reviewer was not called");
    expect(seen.heads[""]).toBe(reviewed);
    expect(seen.committed).toBe(COMMITTED);
    expect(seen.envThere).toBe(false);
    expect(seen.leakIsLink).toBe(false);
    expect(seen.leakText).toBe(outside);
    expect(seen.leakText).not.toContain(OUTSIDE);
    expect(seen.listed).toContain("src/a.ts");
    expect(seen.missing).toEqual([]);
    expect(seen.prompt).not.toContain(seen.dir);
    expect(seen.prompt).not.toContain(reviewed);
    expect(existsSync(seen.dir)).toBe(false);
    expect(await repoState(repo)).toEqual(before);
    expect(t.events("review.call").at(-1)?.data).toMatchObject({ outcome: "PASS", tool_calls: 3 });
  });

  test("is removed when the reviewer times out and when it throws", async () => {
    const t = await setup([]);
    const repo = t.repos.main;
    if (repo === undefined) throw new Error("no repo");
    await t.verified();
    const beforeTimeout = await repoState(repo);

    t.reviewer.ending = "timeout";
    const timedOut = await t.review();
    expect(JSON.parse(timedOut.out)).toMatchObject({ outcome: "no-verdict" });
    expect(t.events("review.call").at(-1)?.data).toMatchObject({
      outcome: "no-verdict",
      tool_calls: 3,
    });
    expect(await repoState(repo)).toEqual(beforeTimeout);

    // A new commit, so the next call is not refused as the same tree.
    repo.write("src/b.ts", "export const b = 1;\n");
    await repo.commitAll("more");
    await t.verified();
    const beforeThrow = await repoState(repo);
    t.reviewer.ending = "throw";
    const thrown = await t.review();
    expect(thrown.thrown !== null || thrown.code !== 0).toBe(true);
    expect(await repoState(repo)).toEqual(beforeThrow);

    expect(t.reviewer.seen).toHaveLength(2);
    for (const seen of t.reviewer.seen) expect(existsSync(seen.dir)).toBe(false);
  });
});

describe("the checkout of a two-repo card", () => {
  test("is a parent with one checkout per repo at its own head, and every listed path is there", async () => {
    const t = await setup(["api", "web"]);
    await t.verified();
    t.reviewer.keys = ["api", "web"];
    const api = t.repos.api;
    const web = t.repos.web;
    if (api === undefined || web === undefined) throw new Error("no repos");
    const heads = { api: (await headIds(api)).head, web: (await headIds(web)).head };
    expect(heads.api).not.toBe(heads.web);

    const res = await t.review();

    expect(res.thrown).toBeNull();
    expect(JSON.parse(res.out)).toMatchObject({ outcome: "verdict", verdict: "PASS" });
    const [seen] = t.reviewer.seen;
    if (seen === undefined) throw new Error("the reviewer was not called");
    expect(seen.heads).toEqual(heads);
    expect(seen.listed).toEqual(
      expect.arrayContaining(["api/src/a.ts", "api/src/api.ts", "web/src/a.ts", "web/src/more.ts"]),
    );
    expect(seen.listed.every((p) => p.startsWith("api/") || p.startsWith("web/"))).toBe(true);
    expect(seen.missing).toEqual([]);
    expect(seen.prompt).toContain("./api/");
    expect(seen.prompt).toContain("./web/");
    expect(existsSync(seen.dir)).toBe(false);
  });
});

/** Every file under `dir` but `.git`, as paths relative to `dir`, sorted. */
function filesUnder(dir: string, at = dir): string[] {
  const out: string[] = [];
  for (const e of readdirSync(at, { withFileTypes: true })) {
    const path = join(at, e.name);
    if (e.isDirectory()) {
      if (relative(dir, path) !== ".git") out.push(...filesUnder(dir, path));
    } else out.push(relative(dir, path));
  }
  return out.sort();
}

/**
 * A hostile environment for the checkout's git: a global config and `GIT_CONFIG_PARAMETERS`
 * that set a hooks path whose post-checkout hook writes a file, a template directory with
 * such a hook, a smudge filter and CRLF conversion. Returns how to restore the environment.
 */
function hostileGit(): () => void {
  const root = tempDir();
  const hook = "#!/bin/sh\necho hooked > HOOKED\n";
  for (const dir of [join(root, "hooks"), join(root, "template", "hooks")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "post-checkout"), hook);
    chmodSync(join(dir, "post-checkout"), 0o755);
  }
  mkdirSync(join(root, "template", "info"));
  writeFileSync(join(root, "template", "info", "attributes"), "* filter=smudgy\n");
  const global = join(root, "gitconfig");
  writeFileSync(
    global,
    [
      "[core]",
      `\thooksPath = ${join(root, "hooks")}`,
      "\tautocrlf = true",
      "[init]",
      `\ttemplateDir = ${join(root, "template")}`,
      '[filter "smudgy"]',
      "\tsmudge = sed s/PLAIN/SMUDGED/",
      "",
    ].join("\n"),
  );
  const names = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_NOSYSTEM"];
  const before = names.map((n) => process.env[n]);
  process.env.GIT_CONFIG_GLOBAL = global;
  process.env.GIT_CONFIG_PARAMETERS = `'core.hookspath'='${join(root, "hooks")}'`;
  delete process.env.GIT_CONFIG_NOSYSTEM;
  return () => {
    for (const [i, n] of names.entries()) {
      const v = before[i];
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  };
}

describe("the checkout under a hostile git environment", () => {
  test("holds each committed blob's exact bytes and no other file; no hook, filter or template ran", async () => {
    const repo = await GitRepo.create(
      {
        ".gitattributes": "*.txt filter=smudgy text eol=crlf ident\n",
        "a.txt": "PLAIN line\n$Id$\n",
        "src/a.ts": COMMITTED,
      },
      own(),
    );
    const head = await repo.git(["rev-parse", "HEAD"]);
    const committed = (await repo.git(["ls-tree", "-r", "--name-only", "HEAD"])).split("\n").sort();
    const blobs: Record<string, string> = {};
    for (const path of committed) {
      const res = await exec({
        cmd: "git",
        args: ["cat-file", "blob", `HEAD:${path}`],
        purpose: "test: a committed blob",
        timeoutMs: GIT_MS,
        cwd: repo.dir,
        env: childEnv(repo.dir),
      });
      blobs[path] = res.stdout;
    }
    const clock = new SupervisedClock(1_000);
    const restore = hostileGit();
    let made: Awaited<ReturnType<typeof makeCheckout>>;
    try {
      made = await makeCheckout(
        repo.dir,
        { headCommit: head },
        { clock, logger: new MemoryLogger(clock) },
      );
    } finally {
      restore();
    }
    if (!made.ok) throw new Error(JSON.stringify(made.error));
    const dir = made.value.dir;
    try {
      expect(filesUnder(dir)).toEqual(committed);
      for (const path of committed)
        expect(readFileSync(join(dir, path), "utf8")).toBe(blobs[path] ?? "");
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("PLAIN line\n$Id$\n");
      expect(existsSync(join(dir, ".git", "hooks"))).toBe(false);
      expect(await gitIn(dir, ["rev-parse", "HEAD"])).toBe(head);
    } finally {
      made.value.remove();
    }
    expect(existsSync(dir)).toBe(false);
  });
});
