/** The Stop hook records idle_since while another process holds spawn.lock. */
import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_000_000;
const ID = "66666666-1111-4111-8111-111111111111";
type Role = "em" | "tl" | "operator" | "retro";
const NAMES: Record<Role, string> = {
  em: "em",
  tl: "tl:P",
  operator: "ops",
  retro: "retro:2026-12-20",
};

function depsFor(home: string, clock: FakeClock, role: Role, extra: Record<string, string>) {
  const deps: CliDeps = {
    clock,
    env: {
      HOME: home,
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: ID,
      DEVD_ROLE: role,
      DEVD_PROJECT: "P",
      ...extra,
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
    readStdin: async () => JSON.stringify({ session_id: ID }),
  };
  return deps;
}

describe.each<Role>(["em", "tl", "operator", "retro"])("the Stop hook of the %s", (role) => {
  test.each([false, true])(
    "sets idle_since while spawn.lock is held (worker op: %p)",
    async (worker) => {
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
        project: role === "tl" ? "P" : null,
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 1,
      });
      opened.value.close();
      const lock = await sessionsLock({ lockDir: join(home, ".devd", "locks"), clock });
      if (!lock.ok) throw new Error(lock.error);
      try {
        const deps = depsFor(home, clock, role, worker ? { DEVD_HQ_STATE: "idle" } : {});
        expect(await main(["hook", "Stop"], deps)).toBe(0);
      } finally {
        lock.value.release();
      }
      const s = Store.open(path, new FakeClock(0));
      if (!s.ok) throw new Error(s.error.kind);
      try {
        expect(s.value.getSession(ID)?.idle_since).toBe(START);
      } finally {
        s.value.close();
      }
    },
  );
});
