import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { outcomeLine } from "../../../src/cli/ship.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import {
  SHIP_REFUSALS,
  type ShipCode,
  type ShipOutcome,
  shipCard,
  shipRefusal,
} from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { CodeHost, CodeHostError, Unreadable } from "../../../src/vcs/code-host.ts";
import type { GitOutput } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CODES: readonly ShipCode[] = [
  "busy",
  "no-verify-pass",
  "no-review-pass",
  "unread-message",
  "no-full-pass",
  "empty",
  "no-subject",
  "private-reference",
  "no-default-branch",
  "rebase-conflict",
  "git-failed",
  "timed-out",
  "push-rejected",
  "gate-busy",
  "check-failed",
  "repo-config",
  "detached-head",
  "default-branch",
  "dirty-worktree",
  "tracker-failed",
  "no-card-text",
  "findPr-failed",
  "openPr-failed",
  "merge-failed",
  "checks-failed",
  "hq-failed",
];

const GENERIC = {
  valid: "the cause named in the detail removed",
  next: "fix the cause named in the detail, then devd ship A-1 again",
};
const CHECKOUT = "check out the card's branch, then devd ship A-1";

const EXPECTED: Partial<Record<ShipCode, { valid: string; next: string }>> = {
  "no-verify-pass": {
    valid: "a PASS devd verify result for this base and tree",
    next: "run devd verify in this worktree, then devd ship A-1 again",
  },
  "no-full-pass": {
    valid: "a PASS devd verify --full result for this base and tree",
    next: "run devd verify --full in this worktree, then devd ship A-1 again",
  },
  "no-review-pass": {
    valid: "a PASS devd review for this base and tree",
    next: "run devd review --card A-1, then devd ship A-1 again",
  },
  "unread-message": {
    valid: "every actionable message to this card read and acked",
    next: "run devd inbox, ack and act on each message, then devd ship A-1 again",
  },
  "dirty-worktree": {
    valid: "a worktree with no uncommitted changes",
    next: "commit or drop the listed changes, run devd verify, then devd ship A-1",
  },
  "no-subject": {
    valid: "a commit subject that says what the change does",
    next: "reword the commit subject, run devd verify, then devd ship A-1",
  },
  "private-reference": {
    valid: "text with no provenance and no private id",
    next: "reword the named line, amend the commit, run devd verify, then devd ship A-1",
  },
  "rebase-conflict": {
    valid: "a branch that rebases cleanly onto the default branch",
    next: "rebase the branch on the default branch by hand, fix the conflicts, run devd verify, then devd ship A-1",
  },
  "check-failed": {
    valid: "every required check passing",
    next: "fix the failing check, push, run devd verify, then devd ship A-1",
  },
  "timed-out": {
    valid: "an answer within the selected timeout",
    next: "inspect the stalled command; for a slow required push hook, use devd ship A-1 --timeout <seconds> (at most 3600)",
  },
  "push-rejected": {
    valid: "a push the remote accepts",
    next: "call devd ship A-1 again; if it repeats, report the card as blocked to the TL",
  },
  "default-branch": { valid: "a card branch, not the default branch", next: CHECKOUT },
  "detached-head": { valid: "a checked-out card branch", next: CHECKOUT },
};

describe("ship refusals", () => {
  test("the table has a row for each of the 26 codes and no other", () => {
    expect(CODES).toHaveLength(26);
    expect(Object.keys(SHIP_REFUSALS).sort()).toEqual([...CODES].sort());
  });

  for (const code of CODES) {
    test(`${code} builds the whole refusal and prints it`, () => {
      const row = EXPECTED[code] ?? GENERIC;
      const refusal = shipRefusal(code, "x", "A-1");
      expect(refusal).toEqual({
        code,
        cause: `ship.${code}`,
        remedy: { kind: "none" },
        detail: "x",
        valid: row.valid,
        next: row.next,
      });
      const outcome: ShipOutcome = { kind: "refused", reason: `${code}: x`, refusal };
      expect(outcomeLine(outcome)).toBe(
        `refused ${code}: x. Valid: ${row.valid}. Next: ${row.next}`,
      );
    });
  }

  test("a next text names the card it was built for", () => {
    expect(shipRefusal("timed-out", "x", "B-7").next).toBe(
      "inspect the stalled command; for a slow required push hook, use devd ship B-7 --timeout <seconds> (at most 3600)",
    );
  });
});

const CONN: Config["connections"] = {
  one: {
    kind: "linear",
    workspace: "personal",
    team: "A",
    api_key_env: "DEVD_TEST_KEY_ONE",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
};
const SINGLE = (path: string): Config => ({
  connections: CONN,
  projects: { p1: { repo: path, connection: "one" } },
});
const KEYED = (path: string): Config => ({
  connections: CONN,
  projects: { p1: { repo: path, repos: { "image-acmeco": { path } }, connection: "one" } },
});
// The refusal comes before any host call, so nothing here is used.
const UNUSED: CodeHostError = { kind: "request-failed", detail: "unused" };
const UNREAD: Unreadable = { kind: "unreadable", detail: "unused" };
const unusedHost: CodeHost = {
  findPr: async () => err(UNUSED),
  openPr: async () => err(UNUSED),
  prState: async () => UNREAD,
  checksAt: async () => UNREAD,
  branchRules: async () => UNREAD,
  branchProtection: async () => UNREAD,
  merge: async () => err(UNUSED),
};

describe("ship repository ownership", () => {
  // A fake git: each directory is a worktree of a common dir and has an origin URL or none.
  const repos = new Map<string, { common: string; origin: string | null }>();
  const clone = (dir: string, origin: string | null, common = join(dir, ".git")) => {
    mkdirSync(common, { recursive: true });
    repos.set(dir, { common, origin });
    return dir;
  };
  const runner = async (req: {
    cwd: string;
    args: readonly string[];
  }): Promise<Result<GitOutput, string>> => {
    const repo = repos.get(req.cwd);
    const out = (stdout: string, exitCode = 0) => ok({ exitCode, stdout, stderr: "" });
    if (repo === undefined) return out("", 128);
    if (req.args.includes("--show-toplevel")) return out(req.cwd);
    if (req.args.includes("--git-common-dir")) return out(repo.common);
    if (req.args[0] === "remote") return repo.origin === null ? out("", 2) : out(repo.origin);
    return out("", 1);
  };
  /** The call as `devd ship` makes it: `shipRepository` picks the clone, `shipCard` checks cwd. */
  async function ship(cwd: string, config: Config, repoKey?: string) {
    const home = tempDir();
    const clock = new FakeClock(0);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    const access = openConnection(
      config,
      "p1",
      { DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      fakeFactory({ one: new FakeTracker([]) }).factory,
    );
    if (!access.ok) throw new Error(access.error.kind);
    if (repoKey !== undefined) {
      store.insertSession({
        session_id: "s1",
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        repo_key: repoKey,
        clone_root: cwd,
        machine: "hq",
        runtime: "fake",
        handle: "h",
        cwd,
        status: "running",
        started_at: clock.now(),
      });
    }
    try {
      const card = LinearId.parse("A-1");
      // Loaded here: a base that does not export it fails by assertion, not by a load error.
      const { shipRepository } = await import("../../../src/cli/ship.ts");
      expect(shipRepository).toBeDefined();
      const picked = shipRepository(config, "p1", "one", store, card, cwd);
      if (!picked.ok) return picked.error;
      return await shipCard(
        { card, cwd, ...picked.value },
        {
          store,
          clock,
          logger: new MemoryLogger(clock),
          git: runner,
          host: () => unusedHost,
          tracker: access.value,
          lockDir: join(home, "locks"),
          deadlineMs: 30_000,
          startDeadline: (ms: number) => clockDeadline(new FakeClock(0), ms),
        },
      );
    } finally {
      store.close();
    }
  }
  const URL = "git@host:o/r.git";
  const TEXT = "does not belong to the task's selected repository";
  // A pass goes on to read the worktree's own config, which these fake clones lack.
  const notOwned = (o: ShipOutcome | string) =>
    typeof o !== "string" &&
    o.kind === "refused" &&
    o.refusal.code === "repo-config" &&
    o.refusal.detail.includes(TEXT);

  test("keyed repos: a second clone with the same origin URL is not refused", async () => {
    const root = tempDir();
    const a = clone(join(root, "a"), URL);
    const b = clone(join(root, "b"), URL);
    expect(notOwned(await ship(b, KEYED(a), "image-acmeco"))).toBe(false);
  });

  test("keyed repos: another origin URL is refused with the selected-repository text", async () => {
    const root = tempDir();
    const a = clone(join(root, "a"), URL);
    const c = clone(join(root, "c"), "git@host:o/other.git");
    const out = await ship(c, KEYED(a), "image-acmeco");
    expect(typeof out !== "string" && out.kind === "refused" ? out.refusal.code : "").toBe(
      "repo-config",
    );
    expect(notOwned(out)).toBe(true);
  });

  test("one repo, no repos: second clone and own clone pass; no origin keeps the common-dir rule", async () => {
    const root = tempDir();
    const a = clone(join(root, "a"), URL);
    const b = clone(join(root, "b"), URL);
    const n = clone(join(root, "n"), null);
    expect(notOwned(await ship(b, SINGLE(a)))).toBe(false);
    expect(notOwned(await ship(a, SINGLE(a)))).toBe(false);
    expect(notOwned(await ship(n, SINGLE(a)))).toBe(true);
  });

  test("repos with no repo_key keeps the common-dir rule: no clone is chosen", async () => {
    const root = tempDir();
    const a = clone(join(root, "a"), URL);
    const b = clone(join(root, "b"), URL);
    expect(typeof (await ship(b, KEYED(a)))).toBe("string");
  });
});
