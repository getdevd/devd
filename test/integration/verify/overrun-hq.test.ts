/**
 * `devd verify` on a worker prints its test-time overrun as a notice and records no follow-up,
 * on HQ or in the worker's own store.
 */

import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { HQ_SSH, HqWorld, SESSION_ENV, withoutRefreshWarning } from "../../helpers/hq-world.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { storeReview } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { withoutLiveOutputLine } from "../../helpers/tmp.ts";

const CARD = SESSION_ENV.DEVD_CARD;
const SLOW = 60_000;
const WRITE = `printf 'unit-tier\\t120\\t100\\n' > "$DEVD_TEST_OVERRUN_FILE"`;

test(
  "the overrun is a notice and adds no follow-up on HQ or the worker",
  async () => {
    const repo = await SandboxRepo.create();
    repo.config({ test: ["sh", "-c", WRITE] });
    mkdirSync(join(repo.home, ".devd"), { recursive: true });
    writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify({ hq: HQ_SSH }));
    const clock = new SupervisedClock(1_000_000);
    const world = new HqWorld(clock);
    const dbPath = join(repo.home, ".devd", "devd.db");
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.saveCardText({
      card_id: LinearId.parse(CARD),
      connection: "main",
      title: "t",
      description: "d",
      saved_at: 0,
    });
    opened.value.close();
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { ...repo.env(), ...SESSION_ENV },
      // A full verify here runs in this process, not in a unit of its own.
      platform: "darwin",
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += withoutLiveOutputLine(t);
      },
      which: () => null,
      tracker: () => {
        throw new Error("devd verify never reaches a tracker");
      },
      reviewer: () => {
        throw new Error("devd verify never reaches a reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
      transport: world,
    };
    const static1 = await main(
      ["verify", "--card", CARD, "--check", repo.check({ no_behaviour: "a refactor" })],
      deps,
    );
    expect(static1).toBe(0);
    // The review ledger is on HQ: the PASS goes there.
    const key = {
      base: await repo.git(["merge-base", "HEAD", "main"]),
      tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
    };
    world.store((s) => storeReview(s, CARD, key, "PASS"));
    const code = await main(["verify", "--full", "--card", CARD], deps);
    expect({ code, err: withoutRefreshWarning(err) }).toEqual({
      code: 0,
      err: "devd verify: tests over target: unit-tier took 120 s, target 100 s\n",
    });
    expect(out).not.toContain("follow-up");
    expect(world.store((s) => s.listFollowups({ connection: "main" }))).toEqual([]);
    const local = Store.open(dbPath, clock);
    if (!local.ok) throw new Error(local.error.kind);
    try {
      expect(local.value.listFollowups({ connection: "main" })).toEqual([]);
    } finally {
      local.value.close();
    }
  },
  SLOW,
);
