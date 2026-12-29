/**
 * A card in PR mode with a fake git and a scripted code host, for the tests of what `devd ship`
 * does with the checks of a pushed commit. The tests call `landPr`, `landedPr` and
 * `reuseMerged` on a context that `openCtx` builds, so no real git or gh starts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config } from "../../src/core/config.ts";
import { clockDeadline } from "../../src/core/deadline.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { type err, ok } from "../../src/core/result.ts";
import { Store } from "../../src/core/store.ts";
import { type LandedLedger, localLedger } from "../../src/ship/ledger.ts";
import { openCtx } from "../../src/ship/ship.ts";
import { openConnection } from "../../src/trackers/cards.ts";
import type {
  CheckResult,
  CodeHost,
  CodeHostError,
  PullRequest,
  Read,
  Unreadable,
} from "../../src/vcs/code-host.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { tempDir } from "./tmp.ts";

export const HEAD = "b".repeat(40);
export const MERGE_COMMIT = "c".repeat(40);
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

const UNUSED: Unreadable = { kind: "unreadable", detail: "not used" };

/** A check run of the pushed head. */
export const run = (
  name: string,
  id: number,
  state: CheckResult["state"],
  source: CheckResult["source"] = "check-run",
): CheckResult => ({ source, id, name, state, sha: HEAD });

/** A code host whose pull request and check reads the test sets. */
export class ScriptedHost implements CodeHost {
  merges = 0;
  opened = 0;
  checks: Read<CheckResult[]> = { kind: "read", value: [] };
  pr: PullRequest;
  constructor(createdAt: number) {
    this.pr = {
      number: 1,
      url: "https://code.example.test/pull/1",
      state: "open",
      headSha: HEAD,
      body: "",
      mergedAt: null,
      mergeCommit: null,
      changedFiles: 1,
      createdAt,
    };
  }
  async findPr() {
    return ok<PullRequest | null>(this.pr);
  }
  async openPr() {
    this.opened++;
    return ok(this.pr);
  }
  async prState() {
    return UNUSED;
  }
  async checksAt() {
    return this.checks;
  }
  async branchRules() {
    return UNUSED;
  }
  async branchProtection() {
    return UNUSED;
  }
  async merge(): Promise<
    ReturnType<typeof ok<PullRequest>> | ReturnType<typeof err<CodeHostError>>
  > {
    this.merges++;
    this.pr = {
      ...this.pr,
      state: "merged",
      mergedAt: 500,
      mergeCommit: MERGE_COMMIT,
    };
    return ok(this.pr);
  }
}

export type WorldOptions = {
  readonly config?: Record<string, unknown>;
  readonly createdAt?: number;
  /** An existing store file to open instead of a new one. */
  readonly dbPath?: string;
  readonly clock?: FakeClock;
  readonly root?: string;
  readonly home?: string;
  readonly host?: ScriptedHost;
  readonly ledger?: (store: Store) => LandedLedger;
};

/** Answers the git commands that `openCtx`, `landPr` and `reuseMerged` ask. */
function answer(root: string, args: readonly string[]): string {
  const [cmd = "", ...rest] = args;
  if (cmd === "rev-parse") {
    if (rest.includes("--show-toplevel")) return root;
    if (rest.includes("--git-common-dir")) return join(root, ".git");
    return rest
      .filter((a) => !a.startsWith("--"))
      .map((r) => (r.endsWith("^{tree}") ? TREE : HEAD))
      .join("\n");
  }
  if (cmd === "merge-base") return MAIN;
  return cmd === "symbolic-ref" ? "devd/A-1" : "";
}

/** The context of a ship call and what it works with. */
export async function world(opts: WorldOptions = {}) {
  const root = opts.root ?? tempDir("checks-world-");
  const home = opts.home ?? tempDir("checks-world-home-");
  mkdirSync(join(root, ".devd"), { recursive: true });
  writeFileSync(
    join(root, ".devd", "config.json"),
    JSON.stringify({
      lint: ["stub-lint"],
      test: ["stub-test"],
      test_report: ".devd/junit.xml",
      ship_mode: "pr",
      ...opts.config,
    }),
  );
  const clock = opts.clock ?? new FakeClock(10_000);
  const dbPath = opts.dbPath ?? join(home, "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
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
  const host = opts.host ?? new ScriptedHost(opts.createdAt ?? 0);
  const ledger = opts.ledger === undefined ? localLedger(store) : opts.ledger(store);
  const ctx = await openCtx(
    { card: "A-1", cwd: root, repo: "example-handle2/one" },
    {
      store,
      clock,
      logger: new MemoryLogger(clock),
      git: async (req) => ok({ exitCode: 0, stdout: answer(root, req.args), stderr: "" }),
      host: () => host,
      tracker: access.value,
      lockDir: join(home, "locks"),
      deadlineMs: 30_000,
      ledger,
    },
    clockDeadline(new FakeClock(0), 30_000),
  );
  if (!ctx.ok) throw new Error(`the context did not open: ${ctx.error.code}`);
  const key = { base: MAIN, head: HEAD, tree: TREE };
  const events = (kind: string) => store.eventsOfKind(kind).map((e) => e.data);
  return { root, home, dbPath, clock, store, host, ctx: ctx.value, key, tracker, events };
}
