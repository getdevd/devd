import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, loadConfig, standaloneInstall } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GIB = 1024 ** 3;

function world(config: Record<string, unknown>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "m", projects: { p1: { repo: "/r/o/one" } }, ...config }),
  );
  const free = { bytes: 20 * GIB };
  const errs: string[] = [];
  const execs: (readonly string[])[] = [];
  const deps: CliDeps = {
    clock: new FakeClock(100 * 24 * 60 * 60_000),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: (s) => errs.push(s),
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
    transport: {
      exec: async (_m, argv) => {
        execs.push(argv);
        return ok({
          pid: 1,
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 0,
        });
      },
    },
  };
  const rows = () => {
    const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
    try {
      const tables = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all();
      return Object.fromEntries(
        tables.map((t) => [
          t.name,
          db.query<{ c: number }, []>(`SELECT count(*) c FROM "${t.name}"`).get()?.c,
        ]),
      );
    } finally {
      db.close();
    }
  };
  return { deps, free, errs, execs, rows, home };
}

describe("the disk limit of a one-machine install", () => {
  test("a top-level limit keeps the install one-machine and sets the pause line", async () => {
    const w = world({ disk: { critical_free_gib: 5 } });
    const config = loadConfig(join(w.home, ".devd", "config.json"));
    expect(config.ok && standaloneInstall(config.value)).toBe(true);
    await main(["tick"], w.deps);
    const before = w.rows();
    w.errs.length = 0;

    w.free.bytes = 10 * GIB;
    expect(await main(["tick"], w.deps)).toBe(0);
    expect(w.errs.join("")).not.toContain("paused for disk");

    w.errs.length = 0;
    w.free.bytes = 4 * GIB;
    const paused = w.rows();
    expect(await main(["tick"], w.deps)).toBe(0);
    expect(w.rows()).toEqual(paused);
    expect(before).not.toBeUndefined();
    const lines = w.errs
      .join("")
      .split("\n")
      .filter((l) => l !== "");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("4 GiB");
    expect(lines[0]).toContain("5 GiB");
    expect(lines[0]).toContain("disk.critical_free_gib");
  });

  test("with no limit the line is 15 GiB", async () => {
    const w = world({});
    await main(["tick"], w.deps);
    w.errs.length = 0;
    w.free.bytes = 14 * GIB;
    expect(await main(["tick"], w.deps)).toBe(0);
    expect(w.errs.join("")).toContain("15 GiB");
  });

  test("the cleanup install reads the top-level lines, and the hq entry wins", async () => {
    const lines = async (config: Record<string, unknown>) => {
      const w = world(config);
      await main(["machine", "sync", "--local"], w.deps);
      return w.execs.map((a) => a.join(" ")).join("\n");
    };
    expect(await lines({ disk: { critical_free_gib: 5, warning_free_gib: 8 } })).toContain(
      `"criticalBytes":${5 * GIB}`,
    );
    const both = await lines({
      disk: { critical_free_gib: 5, warning_free_gib: 8 },
      machines: { hq: { slots: 1, disk: { critical_free_gib: 7, warning_free_gib: 9 } } },
    });
    expect(both).toContain(`"criticalBytes":${7 * GIB}`);
  });

  test("a warning line under the critical line is refused at load", () => {
    const bad = Config.safeParse({ disk: { critical_free_gib: 20, warning_free_gib: 10 } });
    expect(bad.success).toBe(false);
  });

  test("the HQ disk reading uses the top-level line, and the hq entry wins", async () => {
    const { diskUse } = await import("../../../src/tick/disk-use.ts");
    const { newTally } = await import("../../../src/tick/pass.ts");
    const { Store } = await import("../../../src/core/store.ts");
    const { fakeFactory } = await import("../../helpers/fake-tracker.ts");
    const critical = async (config: Config) => {
      const clock = new FakeClock(1_800_000_000_000);
      const opened = Store.open(join(tempDir(), "devd.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      const never = async (): Promise<never> => {
        throw new Error("no such call");
      };
      const ctx: TickCtx = {
        tracker: fakeFactory({}).factory,
        config,
        env: {},
        store,
        unlocked: <T>(body: () => Promise<T>) => body(),
        lockLost: null,
        life: { store, clock, runner: new StubRunner(), lockDir: tempDir(), rolesDir: tempDir() },
        version: "0",
        seams: {
          hostDisk: () => ({ percent: 50, availableBytes: 6 * GIB }),
          scan: never,
          raiseCap: never,
          spawn: never,
          worker: { live: never, stopUnit: never },
        },
        escalation: { to: ["tl", "em", "owner"], afterTicks: 3 },
        tell: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
        tally: newTally(),
        resumed: { landed: false },
        failed: false,
      };
      await diskUse(ctx, "p");
      return store.eventWhere("machine.disk-read", { machine: "hq" }, "newest")?.data.critical;
    };
    expect(await critical({ claude_model: "m", disk: { critical_free_gib: 5 } })).toBe(false);
    expect(
      await critical({ claude_model: "m", disk: { critical_free_gib: 7, warning_free_gib: 9 } }),
    ).toBe(true);
    expect(await critical({ claude_model: "m" })).toBe(true);
    expect(
      await critical({
        claude_model: "m",
        disk: { critical_free_gib: 7, warning_free_gib: 9 },
        machines: { hq: { slots: 1, disk: { critical_free_gib: 5 } } },
      }),
    ).toBe(false);
  });
});
