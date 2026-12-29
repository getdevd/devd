import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GIB = 1024 ** 3;

function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const config: Config = {
    claude_model: "m",
    machines: {},
    projects: { p1: { repo: "/r/o/one" } },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const free = { bytes: 20 * GIB };
  const clock = new FakeClock(100 * 24 * 60 * 60_000);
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
    tick: { freeBytes: () => free.bytes },
  };
  const dbFile = join(home, ".devd", "devd.db");
  const counts = () => {
    const db = new Database(dbFile, { readonly: true });
    try {
      const n = (t: string) => db.query<{ c: number }, []>(`SELECT count(*) c FROM ${t}`).get()?.c;
      return { events: n("events"), messages: n("messages") };
    } finally {
      db.close();
    }
  };
  const log = () =>
    readFileSync(join(home, ".devd", "devd.log"), "utf8")
      .split("\n")
      .filter((l) => l !== "");
  const events = (kind: string) => {
    const db = new Database(dbFile, { readonly: true });
    try {
      return db
        .query<{ c: number }, [string]>("SELECT count(*) c FROM events WHERE kind = ?")
        .get(kind)?.c;
    } finally {
      db.close();
    }
  };
  return { deps, free, counts, log, events, dbFile, clock };
}

describe("the tick under the critical disk line", () => {
  test("pauses without a write, then runs again once space is free", async () => {
    const w = world();
    // A first pass makes the store.
    await main(["tick"], w.deps);
    const lines0 = w.log().length;
    const before = w.counts();
    const runs = w.events("tick.run");

    w.free.bytes = 15 * GIB - 1;
    expect(await main(["tick"], w.deps)).toBe(0);
    const added = w.log().slice(lines0);
    expect(w.counts()).toEqual(before);
    expect(added).toHaveLength(1);
    expect(JSON.parse(added[0] ?? "").free_bytes).toBe(15 * GIB - 1);

    w.free.bytes = 15 * GIB + 1;
    const lines1 = w.log().length;
    await main(["tick"], w.deps);
    expect(w.events("tick.run")).toBeGreaterThan(runs ?? 0);
    const next = w.log().slice(lines1);
    expect(next.some((l) => l.includes("tick_disk_pause"))).toBe(false);
    expect(next.some((l) => l.includes('"tick_start"'))).toBe(true);
    expect(next.some((l) => l.includes('"tick_pass"'))).toBe(true);
  });

  test("makes no backup call while paused", async () => {
    const w = world();
    w.free.bytes = 1;
    const calls: string[] = [];
    const orig = Store.prototype.backupTo;
    Store.prototype.backupTo = (f: string) => {
      calls.push(f);
      return orig.call(this, f);
    };
    try {
      await main(["tick"], w.deps);
    } finally {
      Store.prototype.backupTo = orig;
    }
    expect(calls).toEqual([]);
    expect(w.log().filter((l) => l.includes("tick_disk_pause"))).toHaveLength(1);
  });
});
