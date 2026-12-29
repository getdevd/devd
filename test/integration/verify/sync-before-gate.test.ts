import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The worst chain of waits in one test: setup (repo copy, commits, a push) about 5 s, one
// verify (two 60 s git limits never reached on a local repo; the gate commands are `sh`
// one-liners), one ship call cut by the 30 s ship deadline. The sum is 40 s, below the 55 s
// test timeout and the file's budget_s of 60.
setDefaultTimeout(55_000);

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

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

const CARD = "A-1";

/** A card branch whose lint and test commands each append a line to a log. */
async function setup(files: Record<string, string> = { "a.txt": "start\n" }) {
  const repo = await ShipRepo.create(
    files,
    lastingTempDir("devd-sync-", () => {}),
  );
  const log = join(repo.home, "runs.log");
  repo.config({
    lint: ["sh", "-c", `echo lint >> ${log}`],
    test: ["sh", "-c", `echo test >> ${log}`],
  });
  await repo.commit({ "card.txt": "card\n" }, "Add the card file\n\nThe card adds it.");
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const check = join(repo.home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  return { repo, log, check, dbPath: join(repo.home, ".devd", "devd.db") };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** `verifyCard` with the same sync step the CLI gives it. */
async function verify(t: Setup, stage: "static" | "full" = "static") {
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  const { syncWithDefault } = await import("../../../src/ship/ship.ts");
  expect(verifyCard).toBeDefined();
  expect(syncWithDefault).toBeDefined();
  const clock = new FakeClock(1_000);
  const opened = Store.open(t.dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  try {
    const out = await verifyCard(
      {
        card: CardId.parse(CARD),
        ...(stage === "static" ? { checkPath: t.check } : {}),
        stage,
        cwd: t.repo.dir,
      },
      {
        clock,
        logger: new MemoryLogger(clock),
        env: t.repo.env(),
        store,
        lockDir: join(t.repo.home, "locks"),
        notice: () => {},
        reviewPassed: async (card, base, tree) => store.reviewPassed(card, base, tree),
        syncDefault: async (card, cwd) => {
          const res = await syncWithDefault(
            { card, cwd },
            {
              git: gitRunner({ clock, logger: new MemoryLogger(clock), env: t.repo.env() }),
              store,
              lockDir: join(t.repo.home, "locks"),
              clock,
            },
          );
          return res.ok ? ok(res.value) : err(res.error);
        },
      },
    );
    return { out };
  } finally {
    store.close();
  }
}

const PASS_REPLY = { message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null };

/** Runs a devd command; the reviewer records each prompt it is given. */
async function cli(
  t: Setup,
  argv: readonly string[],
  reviewer = new FakeReviewer(() => ok(PASS_REPLY)),
) {
  const tracker = new FakeTracker(STATES);
  tracker.put(CARD, "In Progress", "Add a file", "The file is added.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  let out = "";
  const deps: CliDeps = {
    clock,
    env: { ...t.repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    cwd: t.repo.dir,
    out: (s) => {
      out += s;
    },
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: reviewer.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: (d) => gitRunner(d),
    codeHost: new FakeCodeHost(t.repo.remote, clock).factory(),
    readStdin: async () => "",
  };
  const code = await main([...argv], deps);
  return { code, out: out.trim(), reviewer };
}

async function ship(t: Setup): Promise<string> {
  return (await cli(t, ["ship", CARD, "--project", "p1"])).out;
}

const runs = (t: Setup) =>
  existsSync(t.log) ? readFileSync(t.log, "utf8").trim().split("\n") : [];

describe("devd verify brings the card onto the default branch first", () => {
  test.concurrent("a Codex plan reports the new base without rewriting its checked-out branch", async () => {
    const t = await setup();
    const oldHead = (await t.repo.git(["rev-parse", "HEAD"])).trim();
    const { base } = await t.repo.key();
    const upstream = await t.repo.moveMain("TEAM.md", "updated upstream\n");
    const clock = new FakeClock(1_000);
    const store = Store.open(t.dbPath, clock);
    if (!store.ok) throw new Error(store.error.kind);
    try {
      const { syncWithDefault } = await import("../../../src/ship/ship.ts");
      const planned = await syncWithDefault(
        { card: CARD, cwd: t.repo.dir, planOnly: true },
        {
          git: gitRunner({ clock, logger: new MemoryLogger(clock), env: t.repo.env() }),
          store: store.value,
          lockDir: join(t.repo.home, "locks"),
          clock,
        },
      );
      expect(planned).toEqual(ok({ rebased: false, move: { head: oldHead, base, upstream } }));
      expect((await t.repo.git(["rev-parse", "HEAD"])).trim()).toBe(oldHead);
      expect(existsSync(join(t.repo.dir, "TEAM.md"))).toBe(false);
      expect(runs(t)).toEqual([]);
    } finally {
      store.value.close();
    }
  });

  test.concurrent("a moved default branch: the card is rebased and the key base is its head", async () => {
    const t = await setup();
    const head = await t.repo.moveMain("TEAM.md", "team\n");
    const { out } = await verify(t);
    expect(out.error).toBeNull();
    await t.repo.git(["fetch", "-q", "origin"]);
    const key = await t.repo.key();
    expect(key.base).toBe(head);
    expect(await t.repo.git(["merge-base", "--is-ancestor", head, "HEAD"])).toBe("");
    const stored = withStore(t.dbPath, (s) =>
      s.getVerification(CardId.parse(CARD), key.base, key.tree, "static"),
    );
    expect(stored?.passed).toBe(true);
    expect(stored?.base_commit).toBe(head);
  });

  test.concurrent("verify then ship: one full gate run and no rebased result", async () => {
    const t = await setup();
    await t.repo.moveMain("TEAM.md", "team\n");
    const first = await verify(t);
    expect(first.out.error).toBeNull();
    const key = await t.repo.key();
    withStore(t.dbPath, (s) => storeReview(s, CARD, key, "PASS"));
    const full = await verify(t, "full");
    expect(full.out.error).toBeNull();
    // Stage 1 ran lint; the full gate ran the tests once. Nothing ran twice.
    expect(runs(t).filter((l) => l === "test")).toEqual(["test"]);
    const shipped = await ship(t);
    expect(shipped).not.toStartWith("rebased");
    expect(shipped).toStartWith("merged");
    // The fake host reports the old main tip as the merge commit, so its tree has no full
    // pass and ship runs the full test command once more, on that main.
    expect(runs(t).filter((l) => l === "test")).toEqual(["test", "test"]);
  });

  test.concurrent("a conflict refuses as ship does and runs no gate step", async () => {
    const t = await setup();
    await t.repo.commit({ "a.txt": "card\n" }, "Change a.txt on the card");
    await t.repo.moveMain("a.txt", "main\n");
    const head = await t.repo.git(["rev-parse", "HEAD"]);
    const { out } = await verify(t);
    expect(out.error?.kind).toBe("rebase-conflict");
    expect(out.error?.kind === "rebase-conflict" && out.error.detail).toStartWith(
      "the card does not rebase cleanly onto ",
    );
    const { errorCodeOf } = await import("../../../src/verify/verify.ts");
    expect(out.error === null ? null : errorCodeOf(out.error)).toBe("rebase-conflict");
    expect(runs(t)).toEqual([]);
    expect(await t.repo.git(["rev-parse", "HEAD"])).toBe(head);
  });

  test.concurrent("an unmoved default branch: nothing changes and lint, tests and the review step stay", async () => {
    const t = await setup();
    const head = await t.repo.git(["rev-parse", "HEAD"]);
    const { out } = await verify(t);
    expect(out.error).toBeNull();
    expect(await t.repo.git(["rev-parse", "HEAD"])).toBe(head);
    expect(runs(t)).toEqual(["lint"]);
    expect(out.result?.passed).toBe(true);
    expect(out.missing?.join(" ")).toContain("review");
    // Without a review PASS the full gate still refuses: the review step is not skipped.
    const unreviewed = await verify(t, "full");
    expect(unreviewed.out.error?.kind).toBe("no-review-pass");
    expect(runs(t)).toEqual(["lint"]);
    const key = await t.repo.key();
    withStore(t.dbPath, (s) => storeReview(s, CARD, key, "PASS"));
    const full = await verify(t, "full");
    expect(full.out.error).toBeNull();
    expect(full.out.result?.passed).toBe(true);
    expect(runs(t)).toEqual(["lint", "test"]);
  });
});
