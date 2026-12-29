import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { Store } from "../../src/core/store.ts";
import { storedVerifyResults } from "../../src/gates/review/verify-results.ts";
import type { SessionRunnerFactory } from "../../src/sessions/runner.ts";
import { gitRunner } from "../../src/vcs/git.ts";
import { FakeSessionRunner, inProcessDevd } from "./fake-runner.ts";
import { FakeSlotPorts } from "./fake-slot-ports.ts";
import { GitRepo } from "./git-repo.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "./preflight.ts";
import { seedSpecState } from "./spec-pass.ts";
import { SupervisedClock } from "./supervised-clock.ts";
import { lastingTempDir } from "./tmp.ts";

/** A clock whose sleeps are virtual and call a hook, so a test can act while a start waits. */
class HookedClock extends SupervisedClock {
  onSleep: (() => void) | null = null;

  override sleep(ms: number): Promise<void> {
    this.onSleep?.();
    return super.sleep(ms);
  }
}

export const A = "11111111-1111-4111-8111-111111111111";
export const B = "22222222-2222-4222-8222-222222222222";

export const ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  PATH: "/usr/bin:/bin",
};

/** A directory that outlives the test, so tests of one file can run at once. */
const own = () => lastingTempDir("devd-worker-", () => {});

export async function setup(
  opts: {
    runner?: SessionRunnerFactory;
    probe?: CliDeps["probe"];
    worktreeGitTimeoutMs?: number;
    inRepo?: boolean;
    /** Replaces the check that the worker runs under sshd; absent means the real check. */
    underSshd?: () => boolean;
    transport?: CliDeps["transport"];
  } = {},
) {
  const home = own();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, own());
  // A verifier checks out the landed commit: here the repo's HEAD.
  const landed = (await repo.git(["rev-parse", "HEAD"])).trim();
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", projects: { p1: { repo: repo.dir } } }),
  );
  writeRepoConfig(repo.dir);
  const clock = new HookedClock(1_000_000);
  const box = { dir: own(), ports: new FakeSlotPorts() };
  /** The box ledger's variables; a test lowers the cap here. */
  const boxEnv: Record<string, string> = { DEVD_BOX_DIR: box.dir, DEVD_BOX_MAX_CHILDREN: "9" };
  const base = {
    clock,
    cwd: opts.inRepo === true ? repo.dir : own(),
    which: whichAll,
    probe: opts.probe ?? fakeProbe(),
    version: TEST_VERSION,
    tracker: () => {
      throw new Error("worker start never reaches a tracker");
    },
    reviewer: () => {
      throw new Error("worker start never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("worker start never reaches a code host");
    },
  };
  const fake = new FakeSessionRunner(
    inProcessDevd({
      ...base,
      runner: () => {
        throw new Error("a session never starts another session in these tests");
      },
    }),
  );
  /** A test sets a gone-check budget here; none means the default. */
  const gone: { budgetMs?: number | undefined } = {};
  async function cli(argv: readonly string[], stdin = "") {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      ...base,
      env: { ...ENV, HOME: home, ...boxEnv },
      slotPorts: () => box.ports,
      goneBudgetMs: gone.budgetMs,
      worktreeGitTimeoutMs: opts.worktreeGitTimeoutMs,
      underSshd: opts.underSshd,
      transport: opts.transport,
      runner: opts.runner ?? fake.factory(),
      readStdin: async () => stdin,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  }
  function store(): Store {
    const res = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  }
  /** Reads the store, closing it again. */
  function inStore<T>(read: (s: Store) => T): T {
    const s = store();
    try {
      return read(s);
    } finally {
      s.close();
    }
  }
  function request(over: Record<string, unknown> = {}) {
    return {
      attempt: A,
      card: "A-1",
      project: "p1",
      repo_path: repo.dir,
      prompt: "go",
      brief: "Card A-1: Greet the user\n\nSay hello.",
      card_text: { connection: "one", title: "Greet the user", description: "Say hello." },
      ...(over.verifier === true
        ? { verifier_checkout: { suffix: "1", landed: [{ repo_key: null, commit: landed }] } }
        : {}),
      ...over,
    };
  }
  const start = async (over: Record<string, unknown> = {}) => {
    const body = request(over);
    const res = await cli(["worker", "start"], JSON.stringify(body));
    // A worker resumes only what headquarters admitted: its copy of the card holds a PASS.
    if (res.code === 0 && typeof body.card === "string")
      inStore((st) => seedSpecState(st, body.card, "PASS"));
    return res;
  };
  const worktree = (card: string) => join(repo.dir, ".devd", "worktrees", card);
  const lockDir = join(home, ".devd", "locks");
  return {
    home,
    repo,
    clock,
    lockDir,
    box,
    boxEnv,
    gone,
    fake,
    cli,
    store,
    inStore,
    start,
    request,
    worktree,
  };
}
