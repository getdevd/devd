import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { clockDeadline } from "../../../src/core/deadline.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { shipCard } from "../../../src/ship/ship.ts";
import { openConnection } from "../../../src/trackers/cards.ts";
import type { CodeHost, CodeHostError, Unreadable } from "../../../src/vcs/code-host.ts";
import type { GitOutput, GitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONN: Config["connections"] = {
  one: {
    kind: "linear",
    workspace: "personal",
    team: "A",
    api_key_env: "DEVD_TEST_KEY_ONE",
    states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
  },
};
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

type Fake = { common: string; origin: string | null };
const URL_A = "https://alice:s3cret@host.example/o/r.git";
const URL_B = "git@host.example:o/other.git";

function setup(
  origins: { sel: Fake["origin"]; wt: Fake["origin"] },
  answer?: (cwd: string) => GitOutput | undefined,
) {
  const root = tempDir();
  const repos = new Map<string, Fake>();
  const clone = (dir: string, origin: string | null) => {
    const common = join(dir, ".git");
    mkdirSync(common, { recursive: true });
    repos.set(dir, { common, origin });
    return dir;
  };
  const sel = clone(join(root, "sel"), origins.sel);
  const wt = clone(join(root, "wt"), origins.wt);
  const runner = async (req: {
    cwd: string;
    args: readonly string[];
  }): Promise<Result<GitOutput, string>> => {
    const repo = repos.get(req.cwd);
    const out = (stdout: string, exitCode = 0) => ok({ exitCode, stdout, stderr: "" });
    if (repo === undefined) return out("", 128);
    if (req.args.includes("--show-toplevel")) return out(req.cwd);
    if (req.args.includes("--git-common-dir")) return out(repo.common);
    if (req.args[0] === "remote") {
      const forced = answer?.(req.cwd);
      if (forced !== undefined) return ok(forced);
      return repo.origin === null ? out("", 2) : out(repo.origin);
    }
    return out("", 1);
  };
  return { sel, wt, runner };
}

async function ship(cwd: string, selected: string, runner: GitRunner) {
  const config: Config = {
    connections: CONN,
    projects: { p1: { repo: selected, repos: { r: { path: selected } }, connection: "one" } },
  };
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
  store.insertSession({
    session_id: "s1",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    repo_key: "r",
    clone_root: cwd,
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd,
    status: "running",
    started_at: clock.now(),
  });
  try {
    const card = LinearId.parse("A-1");
    const { shipRepository } = await import("../../../src/cli/ship.ts");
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

const NOT_OWNED = "does not belong to the task's selected repository";

describe("ship origin read", () => {
  const failing = (selOnly: boolean, out: GitOutput) => (cwd: string) =>
    !selOnly || cwd.endsWith("sel") ? out : undefined;

  test("exit 0 with no text is a failed read that names the clone and the code", async () => {
    const f = setup(
      { sel: URL_B, wt: URL_B },
      failing(true, { exitCode: 0, stdout: "", stderr: "" }),
    );
    const out = await ship(f.wt, f.sel, f.runner);
    if (typeof out === "string" || out.kind !== "refused") throw new Error(JSON.stringify(out));
    expect(out.refusal.code).toBe("git-failed");
    expect(out.refusal.detail).toContain(f.sel);
    expect(out.refusal.detail).toContain("exited 0");
    expect(out.refusal.detail).not.toContain(NOT_OWNED);
  });

  test("exit 128 is a failed read that names the clone, the code and what git wrote", async () => {
    const f = setup(
      { sel: URL_B, wt: URL_B },
      failing(true, { exitCode: 128, stdout: "", stderr: "fatal: boom" }),
    );
    const out = await ship(f.wt, f.sel, f.runner);
    if (typeof out === "string" || out.kind !== "refused") throw new Error(JSON.stringify(out));
    expect(out.refusal.code).toBe("git-failed");
    expect(out.refusal.detail).toContain(f.sel);
    expect(out.refusal.detail).toContain("exited 128");
    expect(out.refusal.detail).toContain("fatal: boom");
    expect(out.refusal.detail).not.toContain(NOT_OWNED);
  });

  test("a failed read keeps what git wrote to stdout", async () => {
    const f = setup(
      { sel: URL_B, wt: URL_B },
      failing(true, { exitCode: 3, stdout: "out-text", stderr: "err-text" }),
    );
    const out = await ship(f.wt, f.sel, f.runner);
    if (typeof out === "string" || out.kind !== "refused") throw new Error(JSON.stringify(out));
    expect(out.refusal.detail).toContain("exited 3");
    expect(out.refusal.detail).toContain("out-text");
    expect(out.refusal.detail).toContain("err-text");
  });

  test("exit 2 still counts as a clone with no origin", async () => {
    const f = setup({ sel: null, wt: URL_B });
    const out = await ship(f.wt, f.sel, f.runner);
    if (typeof out === "string" || out.kind !== "refused") throw new Error(JSON.stringify(out));
    expect(out.refusal.code).toBe("repo-config");
    expect(out.refusal.detail).toContain("no origin");
  });

  test("two different origins show both addresses without user name or password", async () => {
    const f = setup({ sel: URL_A, wt: URL_B });
    const out = await ship(f.wt, f.sel, f.runner);
    if (typeof out === "string" || out.kind !== "refused") throw new Error(JSON.stringify(out));
    expect(out.refusal.code).toBe("repo-config");
    const d = out.refusal.detail;
    expect(d).toContain("https://host.example/o/r.git");
    expect(d).toContain("host.example:o/other.git");
    expect(d).not.toContain("alice");
    expect(d).not.toContain("s3cret");
    expect(d).not.toContain("git@host");
  });
});
