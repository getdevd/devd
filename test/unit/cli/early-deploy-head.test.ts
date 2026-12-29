import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { hqHead } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

afterEach(() => {
  mock.restore();
});

const COMMIT = "ab".repeat(20);
const TREE = "cd".repeat(20);

/** A git runner whose `ls-remote` waits until the test releases it. */
function manualGit(failLs = false, onList: () => void = () => {}) {
  const listings: { req: Parameters<GitRunner>[0]; release: () => void }[] = [];
  const git: GitRunner = async (req) => {
    const a = req.args;
    if (a[0] === "ls-remote") {
      onList();
      await new Promise<void>((release) => listings.push({ req, release }));
      if (failLs) return err("network down");
      return ok({ exitCode: 0, stdout: `${COMMIT}\trefs/heads/${a[2]}\n`, stderr: "" });
    }
    if (a[0] === "rev-parse") return ok({ exitCode: 0, stdout: `${TREE}\n`, stderr: "" });
    return ok({ exitCode: 0, stdout: "", stderr: "" });
  };
  return { git, listings };
}

function repoWith(release: object | null): string {
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      ...(release === null ? {} : { release }),
    }),
  );
  return repo;
}

function world(opts: { worker?: boolean; failLs?: boolean } = {}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const shared = repoWith({ mode: "auto", staging_command: ["deploy"] });
  const plain = repoWith(null);
  const config: Config = {
    claude_model: "m",
    machines: {},
    ...(opts.worker ? { hq: { host: "hq.invalid", user: "u", key: "/k" } } : {}),
    projects: { a: { repo: shared }, b: { repo: shared }, c: { repo: plain } },
  };
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const beatsAtStart: number[] = [];
  const g = manualGit(opts.failLs, () => beatsAtStart.push(beats().n));
  const clock = new FakeClock(100 * 24 * 3_600_000);
  const unhandled: unknown[] = [];
  const onRej = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onRej);
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    probe: fakeProbe(),
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: () => new StubRunner(),
    git: () => g.git,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const beats = () => {
    if (!existsSync(join(home, ".devd", "devd.db"))) return { n: 0 };
    const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
    try {
      return z
        .object({ n: z.number() })
        .parse(db.query("SELECT count(*) AS n FROM events WHERE kind = 'tick.beat'").get());
    } finally {
      db.close();
    }
  };
  /** The phases that the pass has logged so far. */
  const phases = (): string[] => {
    const log = join(home, ".devd", "devd.log");
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.includes('"tick_phase"'))
      .map((l) => z.object({ phase: z.string() }).parse(JSON.parse(l)).phase);
  };
  /** The errors that rules recorded, as "<project>: <error>". */
  const errors = (): string[] => {
    const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
    try {
      return db
        .query(
          "SELECT json_extract(data,'$.project') AS p, json_extract(data,'$.error') AS e FROM events WHERE kind = 'tick.error'",
        )
        .all()
        .map((r) => {
          const row = z.object({ p: z.string(), e: z.string() }).parse(r);
          return `${row.p}: ${row.e}`;
        });
    } finally {
      db.close();
    }
  };
  /** The head commits that the deploy rule decided on. */
  const notDue = (): string[] => {
    const db = new Database(join(home, ".devd", "devd.db"), { readonly: true });
    try {
      return db
        .query(
          "SELECT json_extract(data,'$.commit') AS c FROM events WHERE kind = 'deploy.not-due'",
        )
        .all()
        .map((r) => z.object({ c: z.string() }).parse(r).c);
    } finally {
      db.close();
    }
  };
  return {
    deps,
    g,
    beats,
    beatsAtStart,
    phases,
    notDue,
    errors,
    unhandled,
    stop: () => process.off("unhandledRejection", onRej),
  };
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Gives the event loop many turns, so pending file and store work runs. */
const settle = async () => {
  for (let i = 0; i < 300; i++) await turn();
};

describe("the early read of the deploy branch", () => {
  test("a tick starts one ls-remote for a shared branch before its rules, and waits for none", async () => {
    const w = world();
    const tick = main(["tick"], w.deps);
    await settle();
    expect(w.g.listings.length).toBe(1);
    // The pass has begun its rules while the read is held.
    expect(w.beats().n).toBe(1);
    // The read began before the pass wrote its beat, so before any rule ran.
    expect(w.beatsAtStart).toEqual([0]);
    // The first rule ended while the read is held.
    expect(w.phases()).toContain("expireDecisions");
    expect(w.notDue()).toEqual([]);
    for (const l of w.g.listings) l.release();
    await tick;
    // Both projects shared the one read, and their deploy rule got its head.
    expect(w.g.listings.length).toBe(1);
    expect(w.notDue()).toEqual([COMMIT, COMMIT]);
    w.stop();
  });

  test("a worker tick makes no read", async () => {
    const w = world({ worker: true });
    await main(["tick"], w.deps);
    expect(w.g.listings.length).toBe(0);
    w.stop();
  });

  test("a fresh call makes its own read, and both calls share the first", async () => {
    const g = manualGit();
    const reads = { head: hqHead(g.git) };
    const a = reads.head("/r", "main");
    const b = reads.head("/r", "main");
    await settle();
    expect(g.listings.length).toBe(1);
    const f = reads.head("/r", "main", true);
    await settle();
    expect(g.listings.length).toBe(2);
    for (const l of g.listings) l.release();
    expect(await a).toEqual({ commit: COMMIT, tree: TREE });
    expect(await b).toEqual({ commit: COMMIT, tree: TREE });
    expect(await f).toEqual({ commit: COMMIT, tree: TREE });
  });

  test("a failed read raises at the rule that asks for the head", async () => {
    const g = manualGit(true);
    const asked = hqHead(g.git)("/r", "main").catch((e: unknown) => e);
    await settle();
    for (const l of g.listings) l.release();
    expect(String(await asked)).toContain("ls-remote");
  });

  test("a tick whose early read fails still ends", async () => {
    const w = world({ failLs: true });
    const tick = main(["tick"], w.deps);
    await settle();
    for (const l of w.g.listings) l.release();
    await tick;
    await settle();
    expect(w.unhandled).toEqual([]);
    // The rules after the deploy rule ran, and the pass ended.
    expect(w.phases()).toContain("diskUse");
    // The deploy rule that asked for the head got the error of the read.
    expect(w.errors().some((e) => e.startsWith("a: ") && e.includes("ls-remote"))).toBe(true);
    expect(w.notDue()).toEqual([]);
    w.stop();
  });
});
