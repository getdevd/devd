import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { projectStages } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import * as cards from "../../../src/trackers/cards.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const states = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const STATES = [
  { id: "s1", name: "Todo" },
  { id: "s2", name: "In Progress" },
  { id: "s3", name: "In Review" },
  { id: "s4", name: "Done" },
];
const connection = (api_key_env: string): Connection => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env,
  states,
});
const config = {
  connections: { one: connection("LINEAR_KEY"), acmeco: connection("ACME_LINEAR_API_KEY") },
  projects: { p: { repo: "/r/o/p", connection: "one" } },
} satisfies Config;
const FILE = "LINEAR_KEY=abc\nACME_LINEAR_API_KEY=fff\nOTHER=zzz\n";
const read = () => FILE;

/** The helper, or a no-op before it exists: a base then fails by assertion. */
const forEnv = (...args: Parameters<typeof cards.tlConnectionEnvFor>) =>
  typeof cards.tlConnectionEnvFor === "function" ? cards.tlConnectionEnvFor(...args) : args[2];

describe("tlConnectionEnvFor", () => {
  test("a TL or an EM gets only the named connection's key", () => {
    for (const role of ["tl", "em"]) {
      const env = forEnv(config, "acmeco", { DEVD_ROLE: role }, "/h", read);
      expect(env).toEqual({ DEVD_ROLE: role, ACME_LINEAR_API_KEY: "fff" });
    }
  });
  test("the file's value replaces a variable already set", () => {
    const env = { DEVD_ROLE: "tl", ACME_LINEAR_API_KEY: "mine" };
    expect(forEnv(config, "acmeco", env, "/h", read).ACME_LINEAR_API_KEY).toBe("fff");
  });
  test("an engineer or no role gets env unchanged", () => {
    for (const env of [{ DEVD_ROLE: "engineer" }, {}]) {
      expect(forEnv(config, "acmeco", env, "/h", read)).toBe(env);
    }
  });
});

function setup(role: string, pollEnv: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  writeFileSync(join(home, ".devd", "poll.env"), pollEnv);
  const trackers = { one: new FakeTracker(STATES), acmeco: new FakeTracker(STATES) };
  const { factory } = fakeFactory(trackers);
  let err = "";
  const clock = new FakeClock(1_000);
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_ROLE: role },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => "",
  };
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { deps, store: opened.value, trackers, err: () => err };
}
const A1 = LinearId.parse("A-1");
const A2 = LinearId.parse("A-2");

describe("projectStages keys", () => {
  test("a TL applies a move on a named connection from poll.env", async () => {
    const t = setup("tl", FILE);
    t.trackers.acmeco.put("A-1", "In Progress");
    t.store.setCardStage(A1, "todo", "in_review", "test", { connection: "acmeco" });
    await projectStages(t.deps, t.store, "sessions");
    expect(t.err()).toBe("");
    expect(t.trackers.acmeco.cards.get("A-1")?.state.name).toBe("In Review");
  });
  test("two connections are both applied", async () => {
    const t = setup("tl", FILE);
    t.trackers.one.put("A-1", "In Progress");
    t.trackers.acmeco.put("A-2", "In Progress");
    t.store.setCardStage(A1, "todo", "in_review", "test", { connection: "one" });
    t.store.setCardStage(A2, "todo", "in_review", "test", { connection: "acmeco" });
    await projectStages(t.deps, t.store, "sessions");
    expect(t.err()).toBe("");
    expect(t.trackers.one.cards.get("A-1")?.state.name).toBe("In Review");
    expect(t.trackers.acmeco.cards.get("A-2")?.state.name).toBe("In Review");
  });
  test("an engineer does not read poll.env and gets the not-set warning", async () => {
    const t = setup("engineer", FILE);
    t.trackers.acmeco.put("A-1", "In Progress");
    t.store.setCardStage(A1, "todo", "in_review", "test", { connection: "acmeco" });
    await projectStages(t.deps, t.store, "sessions");
    expect(t.err()).toContain("ACME_LINEAR_API_KEY is not set");
    expect(t.trackers.acmeco.cards.get("A-1")?.state.name).toBe("In Progress");
  });
});
