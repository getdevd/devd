import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { err, ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeReview, storeVerify, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Each test makes one repo and a few git children. The longest test makes two ship calls,
// each with the 30 s ship deadline.
setDefaultTimeout(budget({ git: 6, calls: 2, callMs: SHIP_DEADLINE_MS }));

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
const PASS_REPLY = { message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: null };
const SCORE = {
  scope: 5,
  scope_reason: "only the greeting",
  simplicity: 4,
  simplicity_reason: "short",
  test_quality: 3,
  test_quality_reason: "one case",
};
const TITLE = "Greet the user";
const OTHER_TITLE = "Farewell the user";
const OTHER_GOAL = "The app says goodbye. Files: src/bye.ts";
const GOAL = "The app greets the user by name. Files: src/greet.ts";

async function setup(
  judge: FakeReviewer,
  mode: "direct" | "pr" = "direct",
  judgeFactory?: CliDeps["judge"],
) {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-judge-", () => {}),
  );
  repo.config({ ship_mode: mode });
  await repo.commit(
    { "src/greet.ts": "export const greet = (n: string) => 'hello, ' + n;\n" },
    "Add the greeting\n\nThe app greets by name.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", TITLE, GOAL);
  tracker.put("A-2", "In Progress", OTHER_TITLE, OTHER_GOAL);
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  const dbPath = join(repo.home, ".devd", "devd.db");
  const pass = async () => {
    const key = await repo.key();
    withStore(dbPath, (s) => {
      storeVerify(s, "A-1", key, true);
      storeReview(s, "A-1", key, "PASS");
    });
  };
  await pass();
  let out = "";
  const deps: CliDeps = {
    clock,
    env: { ...repo.env(), DEVD_TEST_KEY_ONE: "sentinel-value-one" },
    cwd: repo.dir,
    out: (t) => {
      out += t;
    },
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: new FakeReviewer(() => ok(PASS_REPLY)).factory(),
    judge: judgeFactory ?? judge.factory(),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    codeHost: host.factory(),
    readStdin: async () => "",
  };
  const ship = async () => {
    const code = await main(["ship", "A-1", "--project", "p1"], deps);
    return { code, out: out.trim() };
  };
  return { repo, dbPath, ship, host, pass };
}

describe("devd ship: the quality judge", () => {
  test.concurrent("a working judge sees the landed card and diff, and its reply is stored", async () => {
    const judge = new FakeReviewer(() => ok({ message: JSON.stringify(SCORE), usage: null }));
    const t = await setup(judge);
    // Another card's change is already on main; it is not part of the landed diff.
    await t.repo.moveMain("src/bye.ts", "export const bye = () => 'goodbye';\n");
    expect((await t.ship()).out).toBe("rebased");
    await t.pass();
    expect((await t.ship()).out).toEndWith("merged");
    expect(judge.prompts).toHaveLength(1);
    const diff = await t.repo.git(["diff", "HEAD~1", "HEAD"]);
    expect(diff).toContain("src/greet.ts");
    expect(judge.prompts[0]).toContain(TITLE);
    expect(judge.prompts[0]).toContain(GOAL);
    expect(judge.prompts[0]).toContain(diff);
    expect(judge.prompts[0]).not.toContain(OTHER_TITLE);
    expect(judge.prompts[0]).not.toContain(OTHER_GOAL);
    expect(judge.prompts[0]).not.toContain("src/bye.ts");
    withStore(t.dbPath, (s) => {
      expect(typeof s.qualityScore).toBe("function");
      expect(s.qualityScore("A-1")).toMatchObject({ ...SCORE, error: null });
    });
  });

  test.concurrent("a judge that throws leaves the ship result as it is and stores the error", async () => {
    const judge = new FakeReviewer(() => {
      throw new Error("judge is down");
    });
    const t = await setup(judge);
    const res = await t.ship();
    expect(res).toEqual({ code: 0, out: "merged" });
    withStore(t.dbPath, (s) => {
      expect(typeof s.qualityScore).toBe("function");
      expect(s.qualityScore("A-1")).toMatchObject({
        scope: null,
        simplicity: null,
        test_quality: null,
        error: "judge is down",
      });
    });
  });

  test.concurrent("a failing judge call stores the error and the card still lands", async () => {
    const judge = new FakeReviewer(() =>
      err({ kind: "process-failed", detail: "exit 1", usage: null }),
    );
    const t = await setup(judge);
    expect((await t.ship()).out).toBe("merged");
    withStore(t.dbPath, (s) => {
      expect(typeof s.qualityScore).toBe("function");
      expect(s.qualityScore("A-1")).toMatchObject({ scope: null, error: "process-failed: exit 1" });
    });
  });

  test.concurrent("a host-made merge commit that is only on the remote is fetched and scored", async () => {
    const judge = new FakeReviewer(() => ok({ message: JSON.stringify(SCORE), usage: null }));
    const t = await setup(judge, "pr");
    // The host makes its merge commit on the remote's main, out of this clone's sight.
    const merge = t.host.merge.bind(t.host);
    let squash = "";
    t.host.merge = async (...args) => {
      await t.repo.moveMain("src/squashed.ts", "export const squashed = 1;\n");
      squash = await t.repo.remoteRef("refs/heads/main");
      return merge(...args);
    };
    const out = (await t.ship()).out;
    expect(out).toBe("merged");
    expect(squash).not.toBe("");
    expect(judge.prompts).toHaveLength(1);
    expect(judge.prompts[0]).toContain("src/squashed.ts");
    withStore(t.dbPath, (s) => {
      expect(s.qualityScore("A-1")).toMatchObject({ ...SCORE, error: null });
    });
  });

  test.concurrent("a judge factory that throws stores the error and the card still lands", async () => {
    const judge = new FakeReviewer(() => ok({ message: JSON.stringify(SCORE), usage: null }));
    const t = await setup(judge, "direct", () => {
      throw new Error("no judge binary");
    });
    expect((await t.ship()).out).toBe("merged");
    withStore(t.dbPath, (s) => {
      expect(typeof s.qualityScore).toBe("function");
      expect(s.qualityScore("A-1")).toMatchObject({ scope: null, error: "no judge binary" });
    });
  });
});
