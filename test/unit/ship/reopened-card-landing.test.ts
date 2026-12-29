/**
 * A card with a recorded landing that is reopened and gets a new commit. Ship reuses the
 * landing only when the branch head is in the default branch.
 */
import { expect, test } from "bun:test";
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
import type {
  CodeHost,
  CodeHostError,
  PullRequest,
  Unreadable,
} from "../../../src/vcs/code-host.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const OLD_LANDING = "9".repeat(40);
const NEW_HEAD = "b".repeat(40);
const MAIN = "2".repeat(40);
const TREE = "e".repeat(40);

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

class UnusedHost implements CodeHost {
  async findPr(): Promise<
    ReturnType<typeof err<CodeHostError>> | ReturnType<typeof ok<PullRequest | null>>
  > {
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

/** PR mode: the host's latest PR for the branch is merged at `headSha`. */
class MergedPrHost extends UnusedHost {
  readonly #headSha: string;
  constructor(headSha: string) {
    super();
    this.#headSha = headSha;
  }
  override async findPr() {
    const pr: PullRequest = {
      number: 1,
      url: "u",
      state: "merged",
      headSha: this.#headSha,
      body: "",
      mergedAt: 500,
      mergeCommit: "c".repeat(40),
      changedFiles: 1,
      createdAt: 0,
    };
    return ok(pr);
  }
}

class NoPrHost extends UnusedHost {
  override async findPr() {
    return ok(null);
  }
}

type Answer = { code: number; out: string };
const done = (out = ""): Answer => ({ code: 0, out });

/** The default branch holds the old landing; it holds the head only when `headInMain`. */
class FakeGit {
  pushes = 0;
  readonly root: string;
  readonly head: string;
  readonly headInMain: boolean;
  constructor(root: string, head: string, headInMain: boolean) {
    this.root = root;
    this.head = head;
    this.headInMain = headInMain;
  }

  answer(args: readonly string[]): Answer {
    const [cmd = "", ...rest] = args;
    if (cmd === "rev-parse") {
      if (rest.includes("--show-toplevel")) return done(this.root);
      if (rest.includes("--git-common-dir")) return done(join(this.root, ".git"));
      const revs = rest.filter((a) => !a.startsWith("--"));
      return done(revs.map((r) => (r.endsWith("^{tree}") ? TREE : this.head)).join("\n"));
    }
    if (cmd === "merge-base") {
      if (rest.includes("--is-ancestor")) {
        const sha = rest[rest.indexOf("--is-ancestor") + 1];
        return { code: sha === this.head && !this.headInMain ? 1 : 0, out: "" };
      }
      return done(MAIN);
    }
    if (cmd === "push") this.pushes++;
    const table: Record<string, string> = {
      "symbolic-ref": "devd/A-1",
      config: "git@example.invalid:one.git",
      diff: "d",
      log: "Add the greeting\n\nThe card adds it.\n",
    };
    return done(table[cmd] ?? "");
  }
}

function world(headInMain: boolean, merged: boolean, mode: "direct" | "pr" = "direct") {
  const root = tempDir("reopened-landing-");
  const home = tempDir("reopened-landing-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      ship_mode: mode,
    }),
  );
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const card = CardId.parse("A-1");
  store.recordLanding(card, OLD_LANDING);
  if (merged) {
    store.recordMerge({
      card_id: card,
      repo: "example-handle2/one",
      merge_time: 500,
      card_class: "1-3",
    });
  }
  const tracker = new FakeTracker([
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done" },
    { id: "s-todo", name: "Todo" },
  ]);
  tracker.put("A-1", "In Review", "Add a greeting", "Say hello.");
  const access = openConnection(
    CONFIG,
    "p1",
    { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    fakeFactory({ one: tracker }).factory,
  );
  if (!access.ok) throw new Error(access.error.kind);
  const git = new FakeGit(root, headInMain ? OLD_LANDING : NEW_HEAD, headInMain);
  return { root, home, git, clock, store, access: access.value };
}

async function run(w: ReturnType<typeof world>, host: CodeHost = new UnusedHost()) {
  const { shipCard } = await import("../../../src/ship/ship.ts");
  expect(shipCard).toBeDefined();
  const runner = async (req: { readonly args: readonly string[] }) => {
    const res = w.git.answer(req.args);
    return ok({ exitCode: res.code, stdout: res.out, stderr: "" });
  };
  try {
    return await shipCard(
      { card: LinearId.parse("A-1"), cwd: w.root, repo: "example-handle2/one" },
      {
        store: w.store,
        clock: w.clock,
        logger: new MemoryLogger(w.clock),
        git: runner,
        host: () => host,
        tracker: w.access,
        lockDir: join(w.home, "locks"),
        deadlineMs: 30_000,
        startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
      },
    );
  } finally {
    w.store.close();
  }
}

test("a merged card with a new commit outside main is not reported merged", async () => {
  const w = world(false, true);
  const outcome = await run(w);
  expect(outcome.kind).toBe("refused");
  if (outcome.kind === "refused") expect(outcome.refusal.code).toBe("no-verify-pass");
  expect(w.git.pushes).toBe(0);
});

test("a recorded landing with a new commit outside main goes on through the gates", async () => {
  const w = world(false, false);
  const outcome = await run(w);
  expect(outcome.kind).toBe("refused");
  if (outcome.kind === "refused") expect(outcome.refusal.code).toBe("no-verify-pass");
  expect(w.git.pushes).toBe(0);
});

test("a merged card whose head is in main still reports merged", async () => {
  const w = world(true, true);
  expect(await run(w)).toEqual({ kind: "merged" });
  expect(w.git.pushes).toBe(0);
});

test("a recorded landing whose head is in main still reports merged", async () => {
  const w = world(true, false);
  expect(await run(w)).toEqual({ kind: "merged" });
  expect(w.git.pushes).toBe(0);
});

test("PR mode: a merged card whose PR has an older head is not reported merged", async () => {
  const w = world(false, true, "pr");
  const outcome = await run(w, new MergedPrHost(OLD_LANDING));
  expect(outcome.kind).toBe("refused");
  if (outcome.kind === "refused") expect(outcome.refusal.code).toBe("no-verify-pass");
});

test("PR mode: no merge record and a merged PR with an older head goes on through the gates", async () => {
  const w = world(false, false, "pr");
  const outcome = await run(w, new MergedPrHost(OLD_LANDING));
  expect(outcome.kind).toBe("refused");
  if (outcome.kind === "refused") expect(outcome.refusal.code).toBe("no-verify-pass");
});

test("PR mode: a merged card whose PR head is the branch head still reports merged", async () => {
  const w = world(false, true, "pr");
  expect(await run(w, new MergedPrHost(NEW_HEAD))).toEqual({ kind: "merged" });
});

test("PR mode: a merged card with no PR on the host is not reported merged", async () => {
  const w = world(false, true, "pr");
  const outcome = await run(w, new NoPrHost());
  expect(outcome.kind).toBe("refused");
  if (outcome.kind === "refused") expect(outcome.refusal.code).toBe("no-verify-pass");
});
