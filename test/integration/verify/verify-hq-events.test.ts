/**
 * `devd verify` on a worker logs its attempt event on HQ. The fake HQ runs the real
 * `devd hq-store` against its own store; the worker keeps no copy of the event.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { HQ_SSH, HqWorld, SESSION_ENV } from "../../helpers/hq-world.ts";
import { turn } from "../../helpers/race.ts";
import { SandboxRepo } from "../../helpers/sandbox-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

const CARD = SESSION_ENV.DEVD_CARD;
const SLOW = 60_000;

async function setup() {
  const repo = await SandboxRepo.create();
  await repo.commitFix();
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify({ hq: HQ_SSH }));
  const clock = new SupervisedClock(1_000);
  const world = new HqWorld(clock);
  const check = repo.check({ no_behaviour: "a docs change" });
  async function verify() {
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { ...repo.env(), ...SESSION_ENV },
      cwd: repo.dir,
      out: () => {},
      err: (t) => {
        err += t;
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
    const code = await main(["verify", "--card", CARD, "--check", check], deps);
    return { code, err };
  }
  function local() {
    const s = Store.open(join(repo.home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.eventsOfKind("verify.attempt");
    } finally {
      s.value.close();
    }
  }
  const hq = () => world.store((s) => s.eventsOfKind("verify.attempt"));
  return { world, verify, local, hq };
}

test(
  "the attempt event is on HQ and not on the worker",
  async () => {
    const t = await setup();
    const res = await t.verify();
    expect(res.code).toBe(0);
    expect(t.hq().map((e) => e.data)).toMatchObject([
      { card: CARD, outcome: "passed", stage: "static" },
    ]);
    expect(t.local()).toEqual([]);
  },
  SLOW,
);

test(
  "a slow HQ: the event is stored when the command returns",
  async () => {
    const t = await setup();
    const exec = t.world.exec.bind(t.world);
    t.world.exec = async (m, argv, opts) => {
      if (argv.includes("appendEvent")) await turn();
      await turn();
      return exec(m, argv, opts);
    };
    expect((await t.verify()).code).toBe(0);
    expect(t.hq()).toHaveLength(1);
  },
  SLOW,
);

test(
  "a rejected append warns and keeps the exit code",
  async () => {
    const t = await setup();
    t.world.failIf = (c) =>
      c.argv.includes("appendEvent") ? { kind: "unreachable", detail: "no route" } : null;
    const res = await t.verify();
    expect(res.code).toBe(0);
    expect(res.err).toContain("could not record verify.attempt on HQ");
    expect(t.hq()).toEqual([]);
    expect(t.local()).toEqual([]);
  },
  SLOW,
);
