import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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

// Loaded here so a base without the check fails by assertion, not by a load error.
const check = await import("../../../src/cli/spec-origin-check.ts").catch(() => null);

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const PASS = {
  verdict: "PASS",
  review_text: "VERDICT: PASS\nfine",
  untagged_slow_criteria: [],
  real_run_criteria: [],
  long_wait_criteria: [],
};

async function git(cwd: string, ...args: string[]): Promise<void> {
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
}

const draft = (repo: string, cited: string) =>
  `# card\n\nRepo: ${repo}\n\n## Where the code is\n\n${cited}\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n`;

/** An origin repo, a clone of it that stays stale, and a home whose project `p` is the clone. */
async function bench() {
  const root = tempDir();
  const origin = join(root, "origin");
  const clone = join(root, "clone");
  const home = join(root, "home");
  mkdirSync(join(origin, "src"), { recursive: true });
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(origin, "src", "a.ts"), "const port = 5433;\n");
  await git(origin, "init", "-q", "-b", "main");
  await git(origin, "add", ".");
  await git(origin, "commit", "-q", "-m", "first");
  await git(root, "clone", "-q", origin, clone);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: { p: { repo: clone } } }),
  );
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const advance = async (change: () => void) => {
    change();
    await git(origin, "add", "-A");
    await git(origin, "commit", "-q", "-m", "next");
  };
  const run = async (body: string) => {
    const file = join(root, "spec.md");
    writeFileSync(file, body);
    const reviewer = new FakeReviewer(() =>
      ok({ message: "VERDICT: PASS\nfine", usage: USAGE, structured: PASS }),
    );
    let error = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: clone,
      out: () => {},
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
    const code = await main(["review", "spec", "--card", "A-1", file, "--project", "p"], deps);
    const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!store.ok) throw new Error("store failed to open");
    const rounds = store.value.specReviewsForCard("A-1").length;
    store.value.close();
    return { code, error, rounds, calls: reviewer.prompts.length };
  };
  return { origin, advance, run };
}

describe("devd review spec: the origin check", () => {
  test("the check module loads", () => {
    expect(check?.originRefusal).toBeDefined();
  });

  test("a file missing at origin is named, though the stale clone holds it", async () => {
    const b = await bench();
    await b.advance(() => rmSync(join(b.origin, "src", "a.ts")));
    const r = await b.run(draft("p", "`src/a.ts` holds it."));
    expect(r.code).not.toBe(0);
    expect(r.error).toContain("`src/a.ts`");
    expect(r.calls).toBe(0);
    expect(r.rounds).toBe(0);
  });

  test("a value missing from the cited file is named, though the stale clone holds it", async () => {
    const b = await bench();
    await b.advance(() => writeFileSync(join(b.origin, "src", "a.ts"), "const port = 5434;\n"));
    const r = await b.run(draft("p", "`src/a.ts` uses port `5433`."));
    expect(r.code).not.toBe(0);
    expect(r.error).toContain("`5433`");
    expect(r.error).toContain("`src/a.ts`");
    expect(r.calls).toBe(0);
  });

  test("a repo that is not the project's is refused", async () => {
    const b = await bench();
    const r = await b.run(draft("other", "`src/a.ts` holds it."));
    expect(r.code).not.toBe(0);
    expect(r.error).toContain("`other`");
    expect(r.calls).toBe(0);
  });

  test("a card whose citations exist reaches the reviewer after refusals used no round", async () => {
    const b = await bench();
    await b.advance(() => writeFileSync(join(b.origin, "src", "a.ts"), "const port = 5434;\n"));
    const refused = await b.run(draft("p", "`src/a.ts` uses port `5433`."));
    expect(refused.rounds).toBe(0);
    const r = await b.run(draft("p", "`src/a.ts` uses port `5434`."));
    expect(r.calls).toBe(1);
    expect(r.rounds).toBe(1);
  });

  test("an origin that cannot be fetched refuses the review", async () => {
    const b = await bench();
    const ok = draft("p", "`src/a.ts` uses port `5433`.");
    rmSync(join(b.origin, ".git"), { recursive: true });
    const r = await b.run(ok);
    expect(r.code).not.toBe(0);
    expect(r.error).toContain("fetch failed");
    expect(r.calls).toBe(0);
    expect(r.rounds).toBe(0);
  });

  test("a file only on a side branch of origin is refused", async () => {
    const b = await bench();
    await git(b.origin, "checkout", "-q", "-b", "side");
    await b.advance(() => writeFileSync(join(b.origin, "src", "side.ts"), "x\n"));
    await git(b.origin, "checkout", "-q", "main");
    const r = await b.run(draft("p", "`src/side.ts` holds it."));
    expect(r.code).not.toBe(0);
    expect(r.error).toContain("`src/side.ts`");
    expect(r.calls).toBe(0);
  });

  test("a value is checked in the file that cites it, not in another cited file", async () => {
    const b = await bench();
    await b.advance(() => writeFileSync(join(b.origin, "src", "b.ts"), "const port = 5433;\n"));
    await b.advance(() => writeFileSync(join(b.origin, "src", "a.ts"), "const port = 5434;\n"));
    const r = await b.run(draft("p", "- `src/a.ts` uses port `5433`.\n- `src/b.ts` is the other."));
    expect(r.code).not.toBe(0);
    expect(r.error).toContain("`5433`");
    expect(r.calls).toBe(0);
  });

  test("a missing root file is named, whatever its name, though another file holds the name", async () => {
    const b = await bench();
    // A dotted name is a file only when the tree holds a file with its ending.
    await b.advance(() => {
      writeFileSync(join(b.origin, "src", "a.ts"), "// see app.example go.mod\n");
      for (const other of ["other.env", "other.example", "other.mod"])
        writeFileSync(join(b.origin, other), "x\n");
    });
    for (const name of [".env", "app.example", "go.mod"]) {
      const r = await b.run(draft("p", `\`src/a.ts\` mentions \`${name}\`.`));
      expect(r.code).not.toBe(0);
      expect(r.error).toContain(`file \`${name}\` is not in the origin`);
      expect(r.calls).toBe(0);
    }
  });

  test("a root file that origin holds owns the values beside it", async () => {
    const b = await bench();
    await b.advance(() => writeFileSync(join(b.origin, "config.toml"), "PORT = 5434\n"));
    const refused = await b.run(draft("p", "`src/a.ts` has `5433`, and `config.toml` has `5433`."));
    expect(refused.code).not.toBe(0);
    expect(refused.error).toContain("`5433` is not in `config.toml`");
    const r = await b.run(draft("p", "`config.toml` sets port `5434`."));
    expect(r.calls).toBe(1);
  });

  test("a value with no cited file to hold it is refused", async () => {
    const b = await bench();
    const r = await b.run(draft("p", "The port is `5433`."));
    expect(r.code).not.toBe(0);
    expect(r.error).toContain("`5433`");
    expect(r.calls).toBe(0);
  });
});
