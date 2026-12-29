import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { openIncident } from "../../../src/tick/base-red.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import {
  type RepairSeams,
  type RepoRef,
  redMainRepair,
} from "../../../src/tick/red-main-repair.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-canceled", name: "Canceled", type: "canceled" },
];
const A = "a".repeat(40);
const REPO = "git@example.com:org/app.git";

/** One project `p` with a fake tracker, a milestone and a store; the repos seam names its repos. */
function world(repos: readonly RepoRef[], projects = ["p"]) {
  const dir = tempDir();
  const conn: NonNullable<Config["connections"]>[string] = {
    kind: "linear",
    workspace: "w",
    team: "A",
    api_key_env: "K",
    states: {
      ready: "Todo",
      in_progress: "In Progress",
      in_review: "In Review",
      done: "Done",
      canceled: "Canceled",
    },
  };
  const config: Config = {
    connections: { c: conn },
    projects: Object.fromEntries(
      projects.map((p) => [p, { repo: `/r/${p}`, connection: "c", current_milestone: "M1" }]),
    ),
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  fake.projectList = projects.map((name) => ({ id: `id-${name}`, name, url: "" }));
  for (const name of projects)
    fake.projectMilestones.set(`id-${name}`, [{ id: `m-${name}`, name: "M1", sortOrder: 1 }]);
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      maxEngineers: 4,
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ok(undefined),
    },
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const seams: RepairSeams = { repos: async () => [...repos] };
  const step = () => redMainRepair(ctx, seams);
  const red = (repo: string, commit: string, check: string, output = "") =>
    openIncident(store, repo, commit, check, "", output);
  const creates = () => fake.calls.filter((c) => c.op === "createCard");
  const comments = () => fake.calls.filter((c) => c.op === "comment");
  const told = (to: string) => store.messagesOf([to]);
  return { dir, config, store, fake, ctx, seams, step, red, creates, comments, told, clock };
}

const DIR = "/home/u/app-next";
const OTHER_DIR = "/home/u/other-folder";
const T1 = "test/unit/one.test.ts";

describe("the likely commits of a repair card", () => {
  test("a landing that stores the configured folder as its repo is listed in the card text", async () => {
    // The folder is named "app-next", the project key is "app": only the folder names the repo.
    const w = world([{ project: "p", repo: REPO, name: "app", dir: DIR, test: ["bun", "test"] }]);
    const mine = "1".repeat(40);
    const other = "2".repeat(40);
    w.store.appendEvent("card.landed", { card: "w_X-1", commit: mine, repo: DIR });
    w.store.appendEvent("card.landed", { card: "w_X-2", commit: other, repo: OTHER_DIR });
    w.red(REPO, A, T1);
    await w.step();
    const made = w.creates()[0];
    if (made?.op !== "createCard") throw new Error("no card");
    expect(made.description).toContain(`* ${mine.slice(0, 12)} landed by w_X-1`);
    expect(made.description).not.toContain(other.slice(0, 12));
  });
});
