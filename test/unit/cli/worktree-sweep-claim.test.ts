import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { selfProc } from "../../../src/poll/retro-solve-claim.ts";
import * as worktrees from "../../../src/sessions/worktrees.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
});

function setup() {
  const home = tempDir("devd-sweep-claim-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/r/o/one" } } }),
  );
  const clock = new FakeClock(5_000);
  const { factory } = fakeFactory({});
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("not used");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: () => NO_GIT,
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
  };
  const events = (kind: string) => {
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return opened.value.eventsOfKind(kind);
    } finally {
      opened.value.close();
    }
  };
  const seed = (f: (s: Store) => void) => {
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    f(opened.value);
    opened.value.close();
  };
  return { deps, events, seed };
}

test("a sweep started by hand does not run beside a sweep that lives", async () => {
  const t = setup();
  const me = selfProc();
  t.seed((s) =>
    s.appendEvent("worktree.sweep-started", { token: "other", pid: me.pid, started: me.started }),
  );
  let calls = 0;
  spies.push(
    spyOn(worktrees, "removeLandedWorktrees").mockImplementation(async () => {
      calls++;
      return { removed: [], warnings: [] };
    }),
  );
  expect(await main(["worktree", "sweep", "--once"], t.deps)).toBe(1);
  expect(calls).toBe(0);
  expect(t.events("worktree.sweep-ended")).toHaveLength(0);
});

test("a sweep by hand starts when the last one ended, and its end event carries its run", async () => {
  const t = setup();
  const me = selfProc();
  t.seed((s) => {
    s.appendEvent("worktree.sweep-started", { token: "old", pid: me.pid, started: me.started });
    s.appendEvent("worktree.sweep-ended", { token: "old", removed: [], warnings: [] });
  });
  spies.push(
    spyOn(worktrees, "removeLandedWorktrees").mockImplementation(async () => ({
      removed: [],
      warnings: [],
    })),
  );
  expect(await main(["worktree", "sweep", "--once"], t.deps)).toBe(0);
  const started = t.events("worktree.sweep-started").at(-1);
  const ended = t.events("worktree.sweep-ended").at(-1);
  expect(started?.data.token).toBeDefined();
  expect(ended?.data.token).toBe(started?.data.token);
});

const DEAD = 2_147_483_000;

test("a child whose poll died still runs when its reservation is the newest, and records itself", async () => {
  const t = setup();
  t.seed((s) => s.appendEvent("worktree.sweep-started", { token: "r", pid: DEAD, started: null }));
  spies.push(
    spyOn(worktrees, "removeLandedWorktrees").mockImplementation(async () => ({
      removed: [],
      warnings: [],
    })),
  );
  expect(await main(["worktree", "sweep", "--once", "--run", "r"], t.deps)).toBe(0);
  const starts = t.events("worktree.sweep-started");
  expect(starts.at(-1)?.data).toMatchObject({ token: "r", pid: process.pid });
  expect(t.events("worktree.sweep-ended").at(-1)?.data.token).toBe("r");
});

test("a child whose reservation was replaced by another run does not sweep", async () => {
  const t = setup();
  t.seed((s) => {
    s.appendEvent("worktree.sweep-started", { token: "r", pid: DEAD, started: null });
    s.appendEvent("worktree.sweep-started", { token: "hand", pid: DEAD, started: null });
  });
  let calls = 0;
  spies.push(
    spyOn(worktrees, "removeLandedWorktrees").mockImplementation(async () => {
      calls++;
      return { removed: [], warnings: [] };
    }),
  );
  expect(await main(["worktree", "sweep", "--once", "--run", "r"], t.deps)).toBe(1);
  expect(calls).toBe(0);
});
