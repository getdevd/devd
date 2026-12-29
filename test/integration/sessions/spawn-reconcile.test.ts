import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { GONE_CONFIRM_MS, GONE_PASS_BUDGET_MS } from "../../../src/sessions/gone-check.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner, inProcessDevd } from "../../helpers/fake-runner.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { cacheLaunchCard } from "../../helpers/launch-card.ts";
import { fakeProbe, TEST_VERSION, whichAll, writeRepoConfig } from "../../helpers/preflight.ts";
import { seedPlan } from "../../helpers/standalone-plan.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The tests run at once, and the end of one removes the plain temp dirs of all of them:
// each test's dirs are kept until the file ends.
const own = () => lastingTempDir("devd-reconcile-", () => {});

// A test starts at most 6 spawns. Each starts up to 12 git children in a row (the preflight
// checks, then the card's worktree), each killed at its 60 s deadline; plus cleanup.
setDefaultTimeout(6 * 12 * 60_000 + 30_000);

const config = (repo: string) => ({
  claude_model: "claude-opus-5-5",
  projects: { p1: { repo } },
});

const ID1 = "00000000-0000-4000-8000-000000000001";
const ID2 = "00000000-0000-4000-8000-000000000002";

async function setup() {
  const home = own();
  mkdirSync(join(home, ".devd"));
  const repo = await GitRepo.create({ "README.md": "one\n" }, own());
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config(repo.dir)));
  writeRepoConfig(repo.dir);
  seedPlan(home);
  const clock = new SupervisedClock(1_000_000);
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const base = {
    clock,
    cwd: repo.dir,
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: () => {
      throw new Error("session tests never reach a tracker");
    },
    reviewer: () => {
      throw new Error("session tests never reach a reviewer");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("session tests never reach a code host");
    },
  };
  const runner: FakeSessionRunner = new FakeSessionRunner(
    inProcessDevd({
      ...base,
      runner: () => {
        throw new Error("a session never starts another session in these tests");
      },
    }),
  );
  /** A test sets a gone-check budget here; none means the default. */
  const gone: { budgetMs?: number | undefined } = {};
  async function cli(argv: readonly string[]) {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      ...base,
      env,
      goneBudgetMs: gone.budgetMs,
      runner: runner.factory(),
      readStdin: async () => "",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
    };
    if (argv[0] === "spawn" && argv[1] === "engineer" && argv.includes("--card")) {
      const db = store();
      try {
        cacheLaunchCard(db, argv[argv.indexOf("--card") + 1] ?? "", clock.now());
      } finally {
        db.close();
      }
    }
    // These tests isolate lifecycle/placement; guard behavior has its own router tests.
    const command =
      argv[0] === "spawn" && argv[1] === "engineer"
        ? [...argv, "--override", "--reason", "lifecycle placement fixture"]
        : argv;
    const code = await main(command, deps);
    return { code, out, err: errText };
  }
  function store(): Store {
    const res = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!res.ok) throw new Error(res.error.kind);
    return res.value;
  }
  function row(id: string) {
    const s = store();
    try {
      return s.getSession(id);
    } finally {
      s.close();
    }
  }
  return { home, repo, clock, runner, gone, cli, store, row };
}

const LogLine = z.object({
  kind: z.string(),
  level: z.string().optional(),
  text: z.string().optional(),
});

function warnings(home: string): string[] {
  const path = join(home, ".devd", "devd.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => LogLine.parse(JSON.parse(l)))
    .filter((r) => r.kind === "message" && r.level === "warn")
    .map((r) => r.text ?? "");
}

const LIMIT = "the limit is 4";

/** Starts Engineers for these cards; each must succeed. */
async function spawnEngineers(s: Awaited<ReturnType<typeof setup>>, cards: readonly string[]) {
  for (const card of cards)
    expect((await s.cli(["spawn", "engineer", "--card", card])).code).toBe(0);
}

describe.concurrent("devd spawn reconciles stale slots", () => {
  test("a session that ended by itself frees its slot and reads gone with no reason", async () => {
    const s = await setup();
    await spawnEngineers(s, ["A-1", "A-2", "A-3", "A-4"]);
    s.runner.kill(ID1);
    const res = await s.cli(["spawn", "engineer", "--card", "A-5"]);
    expect(res).toMatchObject({ code: 0, err: "", out: "hq/eng:A-5\n" });
    expect(s.row(ID1)).toMatchObject({ status: "gone", exit_reason: null, final_usage_at: null });
    expect(s.row(ID2)).toMatchObject({ status: "running" });
    expect(s.row(ID1)?.project).toBe("p1");
    const db = s.store();
    try {
      expect(db.messagesOf(["tl:p1"]).map((m) => m.text)).toEqual(["A-1 ended (process gone)"]);
    } finally {
      db.close();
    }
  });

  test("the exit event names the caller, and a pass budget under 5 s writes nothing", async () => {
    const s = await setup();
    await spawnEngineers(s, ["A-1", "A-2", "A-3", "A-4"]);
    s.runner.kill(ID1);
    s.gone.budgetMs = GONE_CONFIRM_MS;
    const refused = await s.cli(["spawn", "engineer", "--card", "A-5"]);
    expect(refused.err).toContain(LIMIT);
    expect(s.row(ID1)?.status).toBe("running");
    s.gone.budgetMs = undefined;
    expect((await s.cli(["spawn", "engineer", "--card", "A-5"])).code).toBe(0);
    expect(s.row(ID1)?.status).toBe("gone");
    const db = s.store();
    try {
      const exit = db.eventsOfKind("session.exit").find((e) => e.data.session === ID1);
      expect(exit?.data.reason).toBe("spawn.ts:gone-check");
    } finally {
      db.close();
    }
  });

  test("four live sessions still refuse a fifth Engineer", async () => {
    const s = await setup();
    await spawnEngineers(s, ["A-1", "A-2", "A-3", "A-4"]);
    const res = await s.cli(["spawn", "engineer", "--card", "A-5"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain(LIMIT);
    expect(s.row(ID1)?.status).toBe("running");
  });

  test("a status call that fails makes the row unreachable, holding no slot, with a warning", async () => {
    const s = await setup();
    await spawnEngineers(s, ["A-1", "A-2", "A-3", "A-4"]);
    s.runner.statusFails.add(ID1);
    s.runner.kill(ID2);
    const res = await s.cli(["spawn", "engineer", "--card", "A-5"]);
    expect(res.code).toBe(0);
    // A-1 is unreachable and A-2 was freed: A-3, A-4 and A-5 fill three of the four slots.
    expect((await s.cli(["spawn", "engineer", "--card", "A-6"])).code).toBe(0);
    expect(s.row(ID1)?.status).toBe("unreachable");
    expect(warnings(s.home).some((w) => w.includes("eng:A-1"))).toBe(true);
  });

  test("a spawn for the card of an unreachable row is refused, not an insert error", async () => {
    const s = await setup();
    await spawnEngineers(s, ["A-1"]);
    s.runner.statusFails.add(ID1);
    const res = await s.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(s.row(ID1)?.status).toBe("unreachable");
    expect(res.code).toBe(1);
    expect(res.err).toContain("one running Engineer per card");
  });

  test("a row on another machine is not touched", async () => {
    const s = await setup();
    const db = s.store();
    db.insertSession({
      session_id: "remote-1",
      name: "eng:R-1",
      role: "engineer",
      card_id: "R-1",
      project: null,
      machine: "m2",
      runtime: "fake",
      handle: "remote-1",
      cwd: "/elsewhere",
      status: "running",
      started_at: 1,
    });
    db.close();
    expect((await s.cli(["spawn", "em"])).code).toBe(0);
    expect(warnings(s.home).some((w) => w.includes("eng:R-1"))).toBe(false);
    expect(s.row("remote-1")?.status).toBe("running");
  });

  test("crash recovery leaves a reconciled Engineer row to tick, with the slots full or free", async () => {
    const s = await setup();
    await spawnEngineers(s, ["A-1", "A-2", "A-3", "A-4"]);
    s.runner.kill(ID1);
    expect((await s.cli(["spawn", "engineer", "--card", "A-5"])).code).toBe(0);
    // The sweep reads the state of a card whose Engineer is gone: this one is open.
    const db = s.store();
    db.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse("A-1"),
      title: "t",
      state_id: "s",
      state_name: "In Progress",
      url: "",
      refreshed_at: 1,
    });
    db.close();
    const full = await s.cli(["sessions"]);
    expect(full.err).toBe("");
    expect(s.row(ID1)?.status).toBe("gone");
    expect(s.runner.resumes).toHaveLength(0);

    expect((await s.cli(["stop", "eng:A-2"])).code).toBe(0);
    await s.cli(["sessions"]);
    expect(s.runner.resumes).toHaveLength(0);
    expect(s.row(ID1)?.status).toBe("gone");
  });

  test("status calls that never answer stop the reconcile at the pass budget; the spawn still succeeds", async () => {
    const s = await setup();
    await s.cli(["spawn", "tl", "--project", "p1"]);
    await s.cli(["spawn", "engineer", "--card", "A-1"]);
    const hanging = new Set([ID1, ID2]);
    const status = s.runner.status.bind(s.runner);
    const budgets: (number | undefined)[] = [];
    s.runner.status = (ref, opts) => {
      if (!hanging.has(ref.sessionId)) return status(ref);
      budgets.push(opts?.timeoutMs);
      // The status calls are pending when the fake clock reaches the end of the budget;
      // they end when the caller aborts them.
      if (budgets.length === 1) queueMicrotask(() => s.clock.advance(GONE_PASS_BUDGET_MS));
      return new Promise((resolve) => {
        opts?.signal?.addEventListener("abort", () =>
          resolve({ ok: false, error: { kind: "status-failed", detail: "stopped by the caller" } }),
        );
      });
    };
    const before = s.clock.now();
    const res = await s.cli(["spawn", "engineer", "--card", "A-2"]);
    expect(res.code).toBe(0);
    // The runner is told what is left of the budget, so it can kill its own check.
    expect(budgets).toEqual([GONE_PASS_BUDGET_MS, GONE_PASS_BUDGET_MS]);
    // The ticking of git hooks adds a few ms; the budget itself adds its length, no more.
    expect(s.clock.now() - before).toBeGreaterThanOrEqual(GONE_PASS_BUDGET_MS);
    expect(s.clock.now() - before).toBeLessThan(GONE_PASS_BUDGET_MS + 24_000);
    const logged = warnings(s.home);
    expect(logged.some((w) => w.includes("tl:p1"))).toBe(true);
    expect(logged.some((w) => w.includes("eng:A-1"))).toBe(true);
    expect(s.row(ID1)?.status).toBe("running");
    expect(s.row(ID2)?.status).toBe("running");
  });

  test("a status call that ignores its budget and ends late is waited for before the spawn goes on", async () => {
    const s = await setup();
    await s.cli(["spawn", "tl", "--project", "p1"]);
    const events: string[] = [];
    const status = s.runner.status.bind(s.runner);
    s.runner.status = (ref, opts) => {
      if (ref.sessionId !== ID1) return status(ref);
      events.push("status started");
      queueMicrotask(() => s.clock.advance(GONE_PASS_BUDGET_MS));
      return new Promise((resolve) => {
        opts?.signal?.addEventListener("abort", () => {
          // Cleanup that takes more than one turn after the abort.
          events.push("aborted");
          queueMicrotask(() =>
            queueMicrotask(() => {
              events.push("cleaned up");
              resolve({ ok: true, value: "running" });
            }),
          );
        });
      });
    };
    const res = await s.cli(["spawn", "engineer", "--card", "A-1"]);
    expect(res.code).toBe(0);
    expect(events).toEqual(["status started", "aborted", "cleaned up"]);
  });
});
