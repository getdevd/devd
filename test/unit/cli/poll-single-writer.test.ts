import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { acquireLock } from "../../../src/core/locks.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T = 100 * 24 * 60 * 60_000;

function world() {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(join(devd, "locks"), { recursive: true });
  writeFileSync(join(devd, "config.json"), JSON.stringify({ claude_model: "m", machines: {} }));
  const clock = new FakeClock(T);
  const { factory } = fakeFactory({ c1: new FakeTracker([]) });
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    probe: fakeProbe(),
    tracker: factory,
    reviewer: () => {
      throw new Error("a poll never reaches a reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: gitRunner,
    codeHost: () => {
      throw new Error("a poll never ships");
    },
    readStdin: async () => "",
  };
  const eventCount = (): number => {
    const r = Store.open(join(devd, "devd.db"), new FakeClock(T));
    if (!r.ok) throw new Error(r.error.kind);
    try {
      return r.value.eventsOfKind("poll.deferred", "tick.beat", "tick.run").length;
    } finally {
      r.value.close();
    }
  };
  /** Runs `devd poll`, moving the fake clock until it returns. */
  const poll = async (): Promise<number> => {
    const done: { code?: number } = {};
    const run = main(["poll"], deps).then((c) => {
      done.code = c;
    });
    for (let i = 0; i < 80 && done.code === undefined; i++) {
      await new Promise<void>((r) => setImmediate(r));
      clock.advance(5000);
    }
    await run;
    return done.code ?? -1;
  };
  return { devd, poll, err: () => err, eventCount };
}

const LOCK = "poll.lock";

describe("one poll pass at a time", () => {
  test("a second pass exits at once with one line and writes nothing", async () => {
    const w = world();
    const held = await acquireLock(
      join(w.devd, "locks", LOCK),
      { timeoutMs: 0 },
      { clock: new FakeClock(T), label: "poll" },
    );
    if (!held.ok) throw new Error("the first pass must take the lock");
    try {
      const before = w.eventCount();
      expect(await w.poll()).toBe(0);
      expect(w.err().trim().split("\n")).toHaveLength(1);
      expect(w.err()).toContain("another poll pass holds poll.lock");
      expect(w.eventCount()).toBe(before);
    } finally {
      held.value.release();
    }
  });

  test("a lock file that names a dead pid is taken over", async () => {
    const w = world();
    // A record of a process that is gone: no process holds the file, so the pass takes it.
    writeFileSync(
      join(w.devd, "locks", LOCK),
      JSON.stringify({ pid: 2 ** 22 - 1, token: "old", acquired_at: 1, label: "poll" }),
    );
    expect(await w.poll()).toBe(0);
    expect(w.err()).not.toContain("another poll pass");
  });

  test("a pass frees the lock on exit, so the next pass runs", async () => {
    const w = world();
    expect(await w.poll()).toBe(0);
    expect(await w.poll()).toBe(0);
    expect(w.err()).not.toContain("another poll pass");
  });
});
