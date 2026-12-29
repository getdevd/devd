import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Real git and a real store in a temporary devd home: the origin check of a card with no
// `Repo:` line reads the project's own checkout, though the caller stands in another clone.

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const PASS = {
  verdict: "PASS",
  review_text: "VERDICT: PASS\nfine",
  untagged_slow_criteria: [],
  real_run_criteria: [],
  long_wait_criteria: [],
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const run = gitRunner({
    clock: new FakeClock(1),
    logger: new MemoryLogger(new FakeClock(1)),
    env: childEnv(tempDir(), {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    }),
  });
  // hygiene-allow real-deadline: a kill limit for a git command that ends at once.
  const r = await run({ cwd, args, timeoutMs: 3_000 });
  if (!r.ok || r.value.exitCode !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${r.ok ? r.value.stderr : r.error}`);
  return r.value.stdout;
}

/** An origin with a clone for each of A and B; only origin A holds `only-a.txt`. */
async function bench() {
  const root = tempDir();
  const home = join(root, "home");
  mkdirSync(join(home, ".devd"), { recursive: true });
  const clones: Record<string, { origin: string; clone: string }> = {};
  for (const name of ["a", "b"]) {
    const origin = join(root, `origin-${name}`);
    const clone = join(root, `clone-${name}`);
    mkdirSync(origin);
    writeFileSync(join(origin, name === "a" ? "only-a.txt" : "only-b.txt"), "x\n");
    await git(origin, "init", "-q", "-b", "main");
    await git(origin, "add", ".");
    await git(origin, "commit", "-q", "-m", "first");
    await git(root, "clone", "-q", origin, clone);
    clones[name] = { origin, clone };
  }
  const a = clones.a;
  const b = clones.b;
  if (a === undefined || b === undefined) throw new Error("bench");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { p: { repo: a.clone, connection: "c" } },
      linear: { key_file: join(root, "key") },
    }),
  );
  writeFileSync(join(root, "key"), "k\n");
  const tracker = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: tracker });
  const cited = (...files: string[]) =>
    `# card\n\n## Where the code is\n\n${files.map((f) => `\`${f}\``).join(", ")}\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n\n## No real run\n\nThe test card changes nothing; the closest check is the unit test.\n`;
  const run = async (argv: string[]) => {
    const reviewer = new FakeReviewer(() =>
      ok({ message: "VERDICT: PASS\nfine", usage: USAGE, structured: PASS }),
    );
    let out = "";
    let error = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, K: "k" },
      cwd: b.clone,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        error += t;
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
    const code = await main(argv, deps);
    const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!store.ok) throw new Error("store failed to open");
    const rounds = store.value.specReviewsForCard("A-1").length;
    store.value.close();
    return { code, out, error, rounds };
  };
  return { root, a, tracker, cited, run };
}

test("the project's checkout is read, not the caller's clone", async () => {
  const w = await bench();
  const file = join(w.root, "spec.md");
  writeFileSync(file, w.cited("only-a.txt"));
  const head = (await git(w.a.clone, "ls-remote", w.a.origin, "HEAD")).split("\t")[0] ?? "";
  const first = await w.run(["review", "spec", file, "--card", "A-1", "--project", "p"]);
  expect(first.code).toBe(0);
  const line = first.out.split("\n").find((l) => l.startsWith("origin check:")) ?? "";
  const [, , key, path, commit] = line.split(" ");
  expect([key, path]).toEqual(["p", w.a.clone]);
  expect(commit).toBeTruthy();
  expect(head.startsWith(commit ?? "-")).toBe(true);
  expect(first.rounds).toBe(1);
});

test("a tracked card that cites a file origin lacks is refused, then passes once it is removed", async () => {
  const w = await bench();
  w.tracker.put("A-1", "Todo", "t", w.cited("only-a.txt", "only-b.txt"));
  const refused = await w.run(["review", "spec", "--card", "A-1", "--project", "p"]);
  expect(refused.code).toBe(1);
  expect(refused.error + refused.out).toContain("only-b.txt");
  expect(refused.rounds).toBe(0);
  w.tracker.put("A-1", "Todo", "t", w.cited("only-a.txt"));
  const fixed = await w.run(["review", "spec", "--card", "A-1", "--project", "p"]);
  expect(fixed.code).toBe(0);
});
