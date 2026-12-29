import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { gitIn } from "../../helpers/git-in.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(budget({ git: 40 }));

const draft =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";
const PASS = {
  message: "VERDICT: PASS\nfine",
  usage: { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 },
};

/** A bare origin, and a clone that lags it by one commit that adds `file`. */
async function laggingClone(root: string, name: string, file: string) {
  const seed = join(root, `${name}-seed`);
  const origin = join(root, `${name}-origin.git`);
  const clone = join(root, name);
  mkdirSync(seed);
  await gitIn(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "base.txt"), "base\n");
  await gitIn(seed, "add", ".");
  await gitIn(seed, "commit", "-qm", "base");
  await gitIn(root, "clone", "-q", "--bare", seed, origin);
  await gitIn(root, "clone", "-q", origin, clone);
  writeFileSync(join(seed, file), "new\n");
  await gitIn(seed, "add", ".");
  await gitIn(seed, "commit", "-qm", "add file");
  await gitIn(seed, "push", "-q", origin, "HEAD:main");
  return { origin, clone };
}

type Seen = { dir: string; has: Record<string, boolean> };

type Reply = "pass" | "error" | "throw";

async function setup(
  files: string[],
  config: (clone: string, second: string) => object,
  reply: Reply = "pass",
) {
  const root = tempDir();
  const home = join(root, "home");
  mkdirSync(join(home, ".devd"), { recursive: true });
  const main1 = await laggingClone(root, "main", files[0] ?? "f.txt");
  const second = await laggingClone(root, "second", files[1] ?? "g.txt");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: config(main1.clone, second.clone) }),
  );
  const seen: Seen[] = [];
  const reviewer = new FakeSpecReviewer((_prompt) => {
    return ok(PASS);
  });
  reviewer.readsCheckout = true;
  reviewer.respond = () => {
    const dir = reviewer.optionsGiven.at(-1)?.checkout ?? "";
    const has: Record<string, boolean> = {};
    for (const f of [...files, ...files.map((x) => `second/${x}`), "p/f.txt", "second/g.txt"])
      has[f] = existsSync(join(dir, f));
    seen.push({ dir, has });
    if (reply === "throw") throw new Error("boom");
    return reply === "error" ? err({ kind: "no-message", detail: "no", usage: null }) : ok(PASS);
  };
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const errs: string[] = [];
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: main1.clone,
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
    readStdin: async () => "",
  };
  const path = join(root, "card.md");
  writeFileSync(path, `# card\n\n${draft}`);
  const review = (...more: string[]) =>
    main(["review", "spec", "--card", "A-1", path, ...more], deps);
  const rows = () => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
    if (!s.ok) return [];
    try {
      return s.value.specReviewsForCard("A-1");
    } finally {
      s.value.close();
    }
  };
  return { reviewer, seen, errs, review, rows, main1, second, deps };
}

const noProject = () => ({});

test("the reviewer reads a fresh checkout at origin's head, not the lagging cwd", async () => {
  const t = await setup(["f.txt"], noProject);
  expect(existsSync(join(t.main1.clone, "f.txt"))).toBe(false);
  expect(await t.review()).toBe(0);
  expect(t.seen).toHaveLength(1);
  expect(t.seen[0]?.dir).not.toBe(t.main1.clone);
  expect(t.seen[0]?.has["f.txt"]).toBe(true);
});

test("a failed fetch refuses the review: no reviewer call, no round row", async () => {
  const t = await setup(["f.txt"], noProject);
  rmSync(t.main1.origin, { recursive: true, force: true });
  expect(await t.review()).not.toBe(0);
  expect(t.errs.join("")).toContain("git fetch origin failed");
  expect(t.reviewer.optionsGiven).toHaveLength(0);
  expect(t.rows()).toHaveLength(0);
});

const replies: Reply[] = ["pass", "error", "throw"];
for (const reply of replies) {
  test(`the checkout is removed after a reviewer ${reply}`, async () => {
    const t = await setup(["f.txt"], noProject, reply);
    await t.review().catch(() => 1);
    expect(t.seen).toHaveLength(1);
    const dir = t.seen[0]?.dir ?? "";
    expect(dir).not.toBe("");
    expect(existsSync(dir)).toBe(false);
  });
}

test("a project with a second repo gets each repo at <key>/", async () => {
  const t = await setup(["f.txt", "g.txt"], (a, b) => ({
    p: { repo: a, repos: { second: { path: b } } },
  }));
  expect(await t.review("--project", "p")).toBe(0);
  expect(t.seen[0]?.has["p/f.txt"]).toBe(true);
  expect(t.seen[0]?.has["second/g.txt"]).toBe(true);
});

test("a reviewer that does not read a checkout fetches nothing", async () => {
  const t = await setup(["f.txt"], noProject);
  t.reviewer.readsCheckout = false;
  rmSync(t.main1.origin, { recursive: true, force: true });
  expect(await t.review()).toBe(0);
  expect(t.reviewer.optionsGiven[0]?.checkout).toBeUndefined();
});
