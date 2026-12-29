import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deployExecCommand } from "../../../src/cli/deploy-exec.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Connection } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { type DeployCtx, runStagingDeploys } from "../../../src/tick/deploy-run.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);
const connection: Connection = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "KEY",
  states: { ready: "Backlog", in_progress: "Backlog", in_review: "Backlog", done: "Done" },
};

/** One project whose deploy command exits with `exit`; each tick pass is followed by a real `deploy-exec`. */
function world() {
  const clock = new FakeClock(1_000);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      release: { mode: "merge", staging_command: ["deploy"] },
    }),
  );
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: { c: connection }, projects: { p: { repo, connection: "c" } } }),
  );
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.putVerification(
    {
      card_id: CardId.parse("C-1"),
      base_commit: "0".repeat(40),
      tree_id: TREE,
      passed: true,
      verified_at: clock.now(),
      result: {},
    },
    "full",
  );
  const fake = new FakeTracker([
    { id: "s-backlog", name: "Backlog", type: "backlog" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  const { factory } = fakeFactory({ c: fake });
  const started: string[][] = [];
  const ctx: DeployCtx = {
    config: {
      connections: { c: connection },
      projects: { p: { repo, connection: "c" } },
    },
    store,
    env: { HOME: home, KEY: "k" },
    tracker: factory,
    failed: false,
    tally: newTally(),
    seams: {
      clone: async () => null,
      head: async () => ({ commit: COMMIT, tree: TREE }),
      commitsAfter: async () => 3,
    },
    life: {
      clock,
      runner: {
        detach: async (argv) => {
          started.push([...argv]);
          return ok(undefined);
        },
      },
    },
  };
  /** One tick pass, then the started run ends with `exit` through `devd deploy-exec`. */
  const tick = async (exit: number) => {
    const before = started.length;
    await runStagingDeploys(ctx, "p", []);
    if (started.length === before) return;
    const argv = started.at(-1) ?? [];
    const never = () => {
      throw new Error("never reached");
    };
    const deps: CliDeps = {
      clock,
      env: { HOME: home },
      cwd: "/nonexistent",
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: never,
      reviewer: never,
      verifyResults: storedVerifyResults,
      runner: never,
      git: gitRunner,
      codeHost: never,
      readStdin: async () => "",
      exec: async () =>
        ok({
          pid: 1,
          exitCode: exit,
          signal: null,
          timedOut: false,
          stdout: "release lock busy\n",
          stderr: "",
          truncated: false,
          durationMs: 1,
        }),
    };
    expect(await deployExecCommand(argv.slice(1), deps)).toBe(0);
  };
  const evs = (k: string) => store.eventsOfKind(k).map((e) => e.data);
  return { tick, evs, fake, started };
}

describe("a deploy command that exits 75", () => {
  test("is a deferral: it starts again on each tick and files no repair card", async () => {
    const w = world();
    for (let i = 0; i < 5; i++) await w.tick(75);
    expect(w.evs("deploy.launch").map((e) => e.attempt)).toEqual([1, 2, 3, 4, 5]);
    expect(w.evs("deploy.result").map((e) => e.exit)).toEqual([75, 75, 75, 75, 75]);
    expect(readFileSync(String(w.evs("deploy.result")[4]?.output), "utf8")).toContain("deferred");
    expect(w.evs("deploy.repair")).toHaveLength(0);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(0);
  });

  test("does not use up the attempts of a later failure", async () => {
    const w = world();
    await w.tick(75);
    await w.tick(75);
    await w.tick(1);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(0);
    await w.tick(1);
    await w.tick(1);
    expect(w.evs("deploy.launch")).toHaveLength(4);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(1);
  });

  test("a command that exits 1 keeps a failed attempt each time and a card after two", async () => {
    const w = world();
    await w.tick(1);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(0);
    await w.tick(1);
    await w.tick(1);
    expect(w.evs("deploy.launch").map((e) => e.attempt)).toEqual([1, 2]);
    expect(w.fake.calls.filter((c) => c.op === "createCard")).toHaveLength(1);
  });
});
