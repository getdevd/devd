import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { lockDecisions } from "../../../src/core/decisions.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 100 * 24 * 60 * 60_000;

function rig(seed: number, extra: Partial<CliDeps> = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config: Config = {
    claude_model: "m",
    machines: {},
    projects: { p1: { repo: "/r/o/one" }, p2: { repo: "/r/o/two" } },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  for (let i = 0; i < seed; i++)
    opened.value.insertSession({
      session_id: `s${i}`,
      name: `eng:c${i}`,
      role: "engineer",
      card_id: `c${i}`,
      project: i % 2 === 0 ? "p1" : "p2",
      machine: "m",
      runtime: "claude",
      handle: `s${i}`,
      cwd: "/w",
      status: "gone",
      started_at: 1 + i,
    });
  opened.value.close();
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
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
    ...extra,
  };
  const lines = (kind: string) => {
    const log = join(home, ".devd", "devd.log");
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.includes(`"${kind}"`))
      .map((l) => JSON.parse(l));
  };
  return { deps, lines };
}

describe("one tick pass reads the session list a bounded number of times", () => {
  test("50 sessions in 2 projects take at most 3 reads of the list", async () => {
    let reads = 0;
    const { deps } = rig(50, {
      tick: {
        store: (store: Store) =>
          new Proxy(store, {
            get(target, prop) {
              const value = Reflect.get(target, prop);
              if (typeof value !== "function") return value;
              if (prop === "listSessions")
                return () => {
                  reads++;
                  return target.listSessions();
                };
              return value.bind(target);
            },
          }),
      },
    });
    await main(["tick"], deps);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(3);
  });
});

describe("a pass writes tick_start before any step", () => {
  test("a normal pass has one tick_start and one tick_pass with the same beat", async () => {
    const { deps, lines } = rig(0);
    await main(["tick"], deps);
    const start = lines("tick_start");
    const pass = lines("tick_pass");
    expect(start).toHaveLength(1);
    expect(pass).toHaveLength(1);
    expect(typeof start[0].beat).toBe("number");
    expect(start[0].beat).toBe(pass[0].beat);
  });

  /** The clock of a pass whose decisions file is locked: its first sleep is the first step waiting. */
  class WaitingClock extends FakeClock {
    entered = 0;
    readonly act: () => Promise<void>;
    constructor(act: () => Promise<void>) {
      super(NOW);
      this.act = act;
    }
    override sleep(): Promise<void> {
      this.entered++;
      return this.act();
    }
  }

  /** A home whose decisions file holds an ended decision and is locked, so expiry must wait. */
  async function lockedExpiry(act: () => Promise<void>) {
    const clock = new WaitingClock(act);
    const world = rig(0, { clock });
    const path = join(world.deps.env.HOME ?? "", ".devd", "decisions.md");
    writeFileSync(
      path,
      "- Compact. (decision d-11111111, added 1970-01-01, until 1970-01-02T00:00:00Z)\n",
    );
    const held = await lockDecisions(path, new FakeClock(NOW), 0);
    if (!held.ok) throw new Error(held.error);
    return { ...world, clock, held: held.value };
  }

  test("a first step that throws leaves the tick_start line", async () => {
    const w = await lockedExpiry(() => Promise.reject(new Error("first step failed")));
    try {
      await main(["tick"], w.deps).catch(() => undefined);
      expect(w.clock.entered).toBeGreaterThan(0);
      const start = w.lines("tick_start");
      expect(start).toHaveLength(1);
      expect(typeof start[0].beat).toBe("number");
    } finally {
      w.held.release();
    }
  });

  test("a first step that never returns leaves the tick_start line", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const w = await lockedExpiry(() => held);
    const run = main(["tick"], w.deps).catch(() => undefined);
    try {
      // Each turn reads a file, so the pass runs between turns; the loop is bounded.
      const cfg = join(w.deps.env.HOME ?? "", ".devd", "config.json");
      for (let i = 0; i < 5000 && w.clock.entered === 0; i++) await Bun.file(cfg).text();
      // The first step has started and has not returned: the pass is still running.
      expect(w.clock.entered).toBeGreaterThan(0);
      expect(w.lines("tick_pass")).toHaveLength(0);
      expect(w.lines("tick_start")).toHaveLength(1);
    } finally {
      release();
      w.held.release();
      await run;
    }
  });
});

describe("the change stamp of the session list", () => {
  test("moves on a write to sessions, from this or another connection, and not on an event", () => {
    const home = tempDir();
    const path = join(home, "a.db");
    const clock = new FakeClock(NOW);
    const a = Store.open(path, clock);
    const b = Store.open(path, clock);
    if (!a.ok || !b.ok) throw new Error("open");
    const row = (id: string): Parameters<Store["insertSession"]>[0] => ({
      session_id: id,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    expect(typeof a.value.changeStamp).toBe("function");
    const s0 = a.value.changeStamp();
    a.value.appendEvent("tick.beat", {});
    expect(a.value.changeStamp()).toBe(s0);
    a.value.insertSession(row("x"));
    const s1 = a.value.changeStamp();
    expect(s1).not.toBe(s0);
    b.value.insertSession(row("y"));
    expect(a.value.changeStamp()).not.toBe(s1);
    a.value.close();
    b.value.close();
  });
});
