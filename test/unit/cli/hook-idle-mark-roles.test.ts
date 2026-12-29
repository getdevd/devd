/** A turn end marks the session idle and a turn start clears it, for each long-lived role. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_000_000;
const ID = "55555555-1111-4111-8111-111111111111";
type Role = "em" | "tl" | "planner";
const NAMES: Record<Role, string> = { em: "em", tl: "tl:P", planner: "planner:P" };

function depsFor(home: string, clock: FakeClock, role: Role): CliDeps {
  return {
    clock,
    env: {
      HOME: home,
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: ID,
      DEVD_ROLE: role,
      DEVD_PROJECT: "P",
    },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({}).factory,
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
    readStdin: async () => JSON.stringify({ session_id: ID, prompt: "go" }),
  };
}

describe.each<Role>(["em", "tl", "planner"])("the hooks of the %s", (role) => {
  test("a turn end sets idle_since and a turn start clears it", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    const path = join(home, ".devd", "devd.db");
    const clock = new FakeClock(START);
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: ID,
      name: NAMES[role],
      role,
      card_id: null,
      project: role === "em" ? null : "P",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    opened.value.close();
    const idleSince = () => {
      const s = Store.open(path, new FakeClock(0));
      if (!s.ok) throw new Error(s.error.kind);
      try {
        return s.value.getSession(ID)?.idle_since;
      } finally {
        s.value.close();
      }
    };
    const deps = depsFor(home, clock, role);
    expect(await main(["hook", "Stop"], deps)).toBe(0);
    expect(idleSince()).toBe(START);
    expect(await main(["hook", "UserPromptSubmit"], deps)).toBe(0);
    expect(idleSince()).toBeNull();
  });
});
