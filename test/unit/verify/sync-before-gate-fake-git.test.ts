/**
 * Verify then ship against a scripted git whose default branch advanced once before verify.
 * One model answers both the verify git calls (Bun.spawn) and the ship git calls (runner).
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { CodeHost, CodeHostError, Unreadable } from "../../../src/vcs/code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const realSpawn: unknown = Reflect.get(Bun, "spawn");
afterEach(() => {
  Reflect.set(Bun, "spawn", realSpawn);
});

const TREE = "e".repeat(40);
const OLD_BASE = "1".repeat(40);
const NEW_MAIN = "2".repeat(40);
const OLD_HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const MESSAGE = "Add the greeting\n\nThe card adds it.\n";

const CONFIG: Config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "example-handle2/one", connection: "one" } },
};

const UNUSED: CodeHostError = { kind: "request-failed", detail: "direct mode never asks the host" };
const UNREAD: Unreadable = { kind: "unreadable", detail: UNUSED.detail };

/** Direct ship mode lands by a push; the code host is never asked. */
class UnusedHost implements CodeHost {
  async findPr() {
    return err(UNUSED);
  }
  async openPr() {
    return err(UNUSED);
  }
  async prState() {
    return UNREAD;
  }
  async checksAt() {
    return UNREAD;
  }
  async branchRules() {
    return UNREAD;
  }
  async branchProtection() {
    return UNREAD;
  }
  async merge() {
    return err(UNUSED);
  }
}

type Answer = { code: number; out: string };
const done = (out = ""): Answer => ({ code: 0, out });

/** A repo of one card commit on a base; the default branch has moved one commit past it. */
class FakeGit {
  head = OLD_HEAD;
  rebases = 0;
  pushes = 0;
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  /** The merge base of the card with the remote default branch. */
  get base(): string {
    return this.rebases > 0 ? NEW_MAIN : OLD_BASE;
  }

  #revParse(rest: readonly string[]): Answer {
    if (rest.includes("--show-toplevel")) return done(this.root);
    if (rest.includes("--git-common-dir")) return done(join(this.root, ".git"));
    const revs = rest.filter((a) => !a.startsWith("--"));
    const lines = revs.map((r) => {
      if (r.includes("refs/remotes/origin/main")) return NEW_MAIN;
      return r.endsWith("^{tree}") ? TREE : this.head;
    });
    return done(lines.join("\n"));
  }

  #mergeBase(rest: readonly string[]): Answer {
    if (rest.includes("--is-ancestor")) return { code: this.rebases > 0 ? 0 : 1, out: "" };
    return done(this.base);
  }

  #rebase(): Answer {
    this.rebases++;
    this.head = NEW_HEAD;
    return done();
  }

  #push(): Answer {
    this.pushes++;
    return done();
  }

  answer(args: readonly string[]): Answer {
    const [cmd = "", ...rest] = args;
    const table: Record<string, () => Answer> = {
      "rev-parse": () => this.#revParse(rest),
      "symbolic-ref": () => done("devd/A-1"),
      config: () => done("git@example.invalid:one.git"),
      remote: () => done("git@example.invalid:one.git"),
      status: () => done(),
      fetch: () => done(),
      diff: () => done(rest.includes("--name-only") ? "" : "d"),
      "patch-id": () => done("pid 0"),
      "merge-base": () => this.#mergeBase(rest),
      rebase: () => this.#rebase(),
      log: () => done(rest.includes("-1") ? MESSAGE : `${this.head}\x1f${MESSAGE}\x1e`),
      push: () => this.#push(),
    };
    const handler = table[cmd];
    if (handler === undefined)
      throw new Error(`the fake git has no answer for: git ${args.join(" ")}`);
    return handler();
  }
}

const stream = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });

async function world() {
  const root = tempDir("sync-fake-git-");
  const home = tempDir("sync-fake-git-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      ship_mode: "direct",
    }),
  );
  const check = join(home, "check.json");
  writeFileSync(check, JSON.stringify({ no_behaviour: "a docs change" }));
  const git = new FakeGit(root);
  const executed: string[] = [];
  Reflect.set(Bun, "spawn", (argv: string[]) => {
    const [cmd = "", ...args] = argv;
    let out = "";
    let code = 0;
    if (cmd === "git") {
      const res = git.answer(args);
      out = res.out;
      code = res.code;
    } else {
      executed.push(cmd);
    }
    return {
      pid: 2_147_483_646,
      stdout: stream(out),
      stderr: stream(""),
      exited: Promise.resolve(code),
      exitCode: code,
      signalCode: null,
    };
  });
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const tracker = new FakeTracker([
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
    { id: "s-todo", name: "Todo" },
  ]);
  tracker.put("A-1", "In Progress", "Add a greeting", "Say hello.");
  const access = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!access.ok) throw new Error(access.error.kind);
  return { root, home, check, git, executed, clock, store: opened.value, access: access.value };
}

test("verify then ship: one gate run, one rebase, and ship does not rebase", async () => {
  const w = await world();
  const { verifyCard } = await import("../../../src/verify/verify.ts");
  const { shipCard, syncWithDefault } = await import("../../../src/ship/ship.ts");
  expect(verifyCard).toBeDefined();
  expect(syncWithDefault).toBeDefined();
  const logger = new MemoryLogger(w.clock);
  const runner = async (req: { readonly args: readonly string[] }) => {
    try {
      const res = w.git.answer(req.args);
      return ok({ exitCode: res.code, stdout: res.out, stderr: "" });
    } catch (e) {
      return err(String(e));
    }
  };
  const lockDir = join(w.home, "locks");
  const verifyDeps = {
    clock: w.clock,
    logger,
    env: {},
    store: w.store,
    lockDir,
    notice: () => {},
    reviewPassed: async (card: string, base: string, tree: string) =>
      w.store.reviewPassed(card, base, tree),
    syncDefault: async (card: string, cwd: string) => {
      const res = await syncWithDefault(
        { card, cwd },
        {
          git: runner,
          store: w.store,
          lockDir,
          clock: w.clock,
          startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
        },
      );
      return res.ok ? ok(res.value) : err(res.error);
    },
  };
  const card = CardId.parse("A-1");
  try {
    const first = await verifyCard({ card, checkPath: w.check, cwd: w.root }, verifyDeps);
    expect(first.error).toBeNull();
    // The verified base is the moved default branch, reached by exactly one rebase.
    expect(first.result?.base_commit).toBe(NEW_MAIN);
    expect(w.git.rebases).toBe(1);
    w.store.recordReviewVerdict({
      card_id: "A-1",
      base_commit: NEW_MAIN,
      head_tree: TREE,
      round: 1,
      verdict: "PASS",
      findings: "[]",
    });
    const full = await verifyCard({ card, stage: "full", cwd: w.root }, verifyDeps);
    expect(full.error).toBeNull();
    expect(w.executed.filter((c) => c === "stub-test")).toEqual(["stub-test"]);
    expect(w.git.rebases).toBe(1);
    const outcome = await shipCard(
      { card: LinearId.parse("A-1"), cwd: w.root, repo: "example-handle2/one" },
      {
        store: w.store,
        clock: w.clock,
        logger,
        git: runner,
        host: () => new UnusedHost(),
        tracker: w.access,
        lockDir,
        deadlineMs: 30_000,
        startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
      },
    );
    expect(outcome).toEqual({ kind: "merged" });
    expect(w.git.rebases).toBe(1);
    expect(w.executed.filter((c) => c === "stub-test")).toEqual(["stub-test"]);
  } finally {
    w.store.close();
  }
});
