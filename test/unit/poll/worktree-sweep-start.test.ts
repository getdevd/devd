import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;

/** Loads the module inside the test, so a base without it fails by assertion. */
async function sweep() {
  const mod = await import("../../../src/poll/worktree-sweep-start.ts").catch(() => null);
  expect(mod?.startWorktreeSweep).toBeDefined();
  if (mod === null) throw new Error("worktree-sweep-start.ts is missing");
  return mod;
}

/** A scratch devd home with one stored worktree, and a poll that starts a fake child. */
async function polled() {
  const { SWEEP_ENDED, SWEEP_STARTED } = await sweep();
  const { main } = await import("../../../src/cli/router.ts");
  const { storedVerifyResults } = await import("../../../src/gates/review/verify-results.ts");
  const { gitRunner } = await import("../../../src/vcs/git.ts");
  const { StubRunner } = await import("../../helpers/stub-runner.ts");
  const { fakeProbe } = await import("../../helpers/preflight.ts");
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", machines: {}, projects: { p1: { repo: "/r/o/one" } } }),
  );
  const clock = new FakeClock(10 * HOUR);
  const live = new Set<number>();
  const tokens: string[] = [];
  let pids = 100;
  const deps: CliDeps = {
    clock,
    env: { HOME: home, DEVD_TEST_POLL_LOCK: "off" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe(),
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
    worktreeSweep: {
      alive: ({ pid }) => live.has(pid),
      start: (token) => {
        tokens.push(token);
        live.add(++pids);
        // The child records its own process, as the command does.
        withStore((s) =>
          s.appendEvent("worktree.sweep-started", { token, pid: pids, started: null }),
        );
        return { pid: pids };
      },
    },
  };
  const withStore = <T>(f: (s: Store) => T): T => {
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return f(opened.value);
    } finally {
      opened.value.close();
    }
  };
  withStore((s) =>
    s.recordWorktree({
      card_id: "C-1",
      machine: "hq",
      path: "/w/C-1",
      branch: "devd/C-1",
      created_at: 1,
    }),
  );
  const pass = async () => {
    const code = await main(["poll"], deps);
    expect(code).toBe(0);
  };
  const end = (token: string) => withStore((s) => s.appendEvent(SWEEP_ENDED, { token }));
  return { pass, tokens, live, clock, end, withStore, SWEEP_STARTED, pids: () => pids };
}

test("a poll starts the clean-up once an hour, never twice at the same time", async () => {
  const t = await polled();
  // None ran yet: the first poll starts one and returns while the child still runs.
  await t.pass();
  expect(t.tokens).toHaveLength(1);
  expect(t.live.has(t.pids())).toBe(true);
  // It still runs: no second one, however late.
  t.clock.advance(5 * HOUR);
  await t.pass();
  expect(t.tokens).toHaveLength(1);
  // It ends: none within the hour after the end, one when the hour has passed.
  t.live.clear();
  t.end(t.tokens[0] ?? "");
  t.clock.advance(HOUR - 1000);
  await t.pass();
  expect(t.tokens).toHaveLength(1);
  t.clock.advance(1000);
  await t.pass();
  expect(t.tokens).toHaveLength(2);
  await t.pass();
  expect(t.tokens).toHaveLength(2);
});

test("an end of another run does not stop the check of a running one", async () => {
  const t = await polled();
  await t.pass();
  t.clock.advance(2 * HOUR);
  // A direct run ended; the poll's child (live) has not.
  t.end("another-run");
  t.clock.advance(2 * HOUR);
  await t.pass();
  expect(t.tokens).toHaveLength(1);
});

test("a dead child with no end event counts as ended when it started", async () => {
  const t = await polled();
  await t.pass();
  t.live.clear();
  t.clock.advance(HOUR - 1000);
  await t.pass();
  expect(t.tokens).toHaveLength(1);
  t.clock.advance(1000);
  await t.pass();
  expect(t.tokens).toHaveLength(2);
});

test("a process that reuses the id of a dead child is not taken for the sweep", async () => {
  const { startWorktreeSweep, SWEEP_STARTED } = await sweep();
  const clock = new FakeClock(10 * HOUR);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.recordWorktree({
    card_id: "C-1",
    machine: "hq",
    path: "/w/C-1",
    branch: "devd/C-1",
    created_at: 1,
  });
  store.appendEvent(SWEEP_STARTED, { token: "t", pid: 7, started: "100" });
  clock.advance(3 * HOUR);
  let starts = 0;
  // Id 7 lives, but with another start time: a different process.
  const alive = ({ pid, started }: { pid: number; started: string | null }) =>
    pid === 7 && started === "999";
  const go = () =>
    startWorktreeSweep({
      store,
      clock,
      alive,
      start: (_t: string) => {
        starts++;
        return { pid: 8 };
      },
      warn: () => {},
    });
  expect(go()).toBe(true);
  expect(starts).toBe(1);
});

test("with no stored worktree no clean-up starts", async () => {
  const { startWorktreeSweep } = await sweep();
  const clock = new FakeClock(10 * HOUR);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const start = () => {
    throw new Error("must not start");
  };
  expect(
    startWorktreeSweep({ store: opened.value, clock, alive: () => false, start, warn: () => {} }),
  ).toBe(false);
});

test("a start that fails is a warning and the next pass tries again", async () => {
  const { startWorktreeSweep } = await sweep();
  const clock = new FakeClock(10 * HOUR);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const warnings: string[] = [];
  opened.value.recordWorktree({
    card_id: "C-1",
    machine: "hq",
    path: "/w/C-1",
    branch: "devd/C-1",
    created_at: 1,
  });
  const deps = {
    store: opened.value,
    clock,
    alive: () => false,
    warn: (l: string) => warnings.push(l),
  };
  expect(
    startWorktreeSweep({
      ...deps,
      start: (_token: string) => {
        throw new Error("no binary");
      },
    }),
  ).toBe(false);
  expect(warnings).toHaveLength(1);
  expect(startWorktreeSweep({ ...deps, start: (_token: string) => ({ pid: 7 }) })).toBe(true);
});

test("the poll's claim stands before the child starts, so a sweep by hand is kept out", async () => {
  const { startWorktreeSweep, runningSweep } = await sweep();
  const clock = new FakeClock(10 * HOUR);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.recordWorktree({
    card_id: "C-1",
    machine: "hq",
    path: "/w/C-1",
    branch: "devd/C-1",
    created_at: 1,
  });
  const seen: string[] = [];
  let given = "";
  startWorktreeSweep({
    store,
    clock,
    alive: () => true,
    warn: () => {},
    start: (token: string) => {
      given = token;
      seen.push(runningSweep(store, () => true) ?? "none");
      return { pid: 4242 };
    },
  });
  expect(given).not.toBe("");
  expect(seen).toEqual([given]);
});
