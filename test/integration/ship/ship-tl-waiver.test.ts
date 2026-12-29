/**
 * `devd ship` lands a key only after a PASS review. A TL waiver counts toward that PASS only
 * once the re-check keeps it: a pending or removed one is refused, a kept one lands.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { ok } from "../../../src/core/result.ts";
import type { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ShipRepo, storeVerify, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// Setup is a repo with a commit (about 6 git children); the worst test makes one ship call.
setDefaultTimeout(budget({ git: 8, calls: 1, callMs: SHIP_DEADLINE_MS }));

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
const F1 = {
  id: "F1",
  severity: "blocker",
  file: "src/greet.ts",
  line: 1,
  problem: "p",
  fix: "f",
  disposition: "blocking",
};

/** A repo whose key has a passing verify, two FAIL reviews of F1, a disputed reply and a pending TL waiver. */
async function setup() {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-ship-waiver-", () => {}),
  );
  repo.config({});
  await repo.commit(
    { "src/greet.ts": "export const greet = (n: string) => 'hi ' + n;\n" },
    "Add the greeting\n\nThe app greets by name.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet the user", "The app greets the user by name.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  // The stock fake host lands a PR without moving main: this one fast-forwards main as a host does.
  class LandingHost extends FakeCodeHost {
    override async merge(...args: Parameters<FakeCodeHost["merge"]>) {
      const res = await super.merge(...args);
      if (res.ok) await repo.gitIn(repo.remote, ["update-ref", "refs/heads/main", args[1]]);
      return res;
    }
  }
  const host = new LandingHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok({ message: "{}", usage: null }));
  const dbPath = join(repo.home, ".devd", "devd.db");
  const key = await repo.key();
  withStore(dbPath, (s: Store) => {
    storeVerify(s, "A-1", key, true);
    for (const round of [1, 2]) {
      s.recordReviewVerdict({
        card_id: "A-1",
        base_commit: key.base,
        head_tree: key.tree,
        round,
        verdict: "FAIL",
        findings: JSON.stringify([F1]),
      });
    }
    s.recordFindingReply({
      card: "A-1",
      finding: "F1",
      kind: "disputed",
      ref: null,
      reason: "wrong",
      expected_row: 2,
    });
    const res = s.waiveFinding({
      card: "A-1",
      finding: "F1",
      reason: "ruled",
      caller_role: "tl",
      session_id: "s1",
      evidence: "src/greet.ts:1 foo",
      check_cmd: "grep foo src/greet.ts",
      check_output: "",
      check_exit: 0,
    });
    expect(res).toEqual({ kind: "waived", passed: null });
  });
  async function ship() {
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
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: host.factory(),
      readStdin: async () => "",
    };
    await main(["ship", "A-1", "--project", "p1"], deps);
    return out.trim();
  }
  return { dbPath, ship, repo, host };
}

describe("devd ship and a TL waiver", () => {
  test.concurrent("a pending waiver is refused with no-review-pass", async () => {
    const t = await setup();
    const before = await t.repo.remoteRef("refs/heads/main");
    expect(await t.ship()).toStartWith("refused no-review-pass");
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
    expect(t.host.prs.filter((p) => p.state === "merged")).toEqual([]);
  });

  test.concurrent("a removed waiver is refused with no-review-pass", async () => {
    const t = await setup();
    withStore(t.dbPath, (s) => expect(s.recheckWaiver("A-1", "F1", false).kind).toBe("rechecked"));
    const before = await t.repo.remoteRef("refs/heads/main");
    expect(await t.ship()).toStartWith("refused no-review-pass");
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(before);
  });

  test.concurrent("a kept waiver lands the card", async () => {
    const t = await setup();
    withStore(t.dbPath, (s) => expect(s.recheckWaiver("A-1", "F1", true).kind).toBe("rechecked"));
    const before = await t.repo.remoteRef("refs/heads/main");
    expect(await t.ship()).toBe("waived F1 (tl): ruled\nmerged");
    const shipped = await t.repo.git(["rev-parse", "HEAD"]);
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(shipped);
    expect(shipped).not.toBe(before);
  });
});
