/** The second check of a red main runs on a worker with a clone, not on HQ. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { BaseCheckReply, BaseCheckRequest } from "../../../src/remote/worker.ts";
import {
  baseRedPass,
  type ExecRunner,
  tickWorlds,
  type WorldCtx,
} from "../../../src/tick/base-red.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CHECK = "test/t.test.ts";
const WORKER_ROOT = "/srv/clone/app";

const ORIGIN = "git@example.invalid:o/app.git";
const COMMIT = "a".repeat(40);

/** Stand-in for git and for the test command on HQ: `hqRuns` lists each test command that ran. */
function fakeRunner(hqRuns: string[]): ExecRunner {
  return async (req) => {
    const out = (stdout = "", exitCode = 0) =>
      ok({
        pid: 1,
        exitCode,
        signal: null,
        timedOut: false,
        stdout,
        stderr: "",
        truncated: false,
        durationMs: 1,
      });
    if (req.cmd !== "git") {
      hqRuns.push(req.cmd);
      return out(`failed unit file: ${CHECK}\n`, 1);
    }
    const [sub = ""] = req.args ?? [];
    if (sub === "remote") return out(`${ORIGIN}\n`);
    if (sub === "rev-parse") return out(`${COMMIT}\n`);
    if (sub === "ls-tree") return out(`${CHECK}\n`);
    return out();
  };
}

type Kind = "pass" | "fail" | "nothing" | "throw" | "no-answer";

/** A pass of the tick over one open record, with the worker answering as `kind` says. */
function world(opts: {
  workers: Config["machines"];
  answer?: Kind;
  power?: Record<string, "running" | "stopped">;
}) {
  const root = tempDir("red-main-worker-");
  const hqRuns: string[] = [];
  const config: Config = {
    connections: {},
    projects: { app: { repo: root, connection: "none" } },
    ...(opts.workers === undefined ? {} : { machines: opts.workers }),
  };
  const opened = Store.open(join(tempDir("red-main-store-"), "devd.db"), new FakeClock(1_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const [machine, state] of Object.entries(opts.power ?? {}))
    store.setMachinePower({
      machine,
      state,
      changed_at: 1,
      idle_polls: 0,
      idle_since: null,
    });
  store.openBaseRedRow(ORIGIN, COMMIT, CHECK, "evidence.txt");
  const calls: { alias: string; req: BaseCheckRequest }[] = [];
  const ensured: string[] = [];
  const answer = opts.answer ?? "pass";
  const reply = (failed: string[]): BaseCheckReply => ({
    result: "ok",
    host: "worker-1",
    run: { kind: "done", failed },
    tail: failed.length === 0 ? "" : "1 fail",
  });
  const ctx: WorldCtx = {
    config,
    store,
    env: childEnv(tempDir("red-main-home-")),
    runner: fakeRunner(hqRuns),
    life: {
      clock: new FakeClock(1_000),
      ensure: async (alias) => {
        ensured.push(alias);
        return ok(undefined);
      },
    },
    seams: {
      worker: {
        baseCheck: async (alias, req) => {
          calls.push({ alias, req });
          if (answer === "throw") throw new Error("boom");
          if (answer === "no-answer") return err({ kind: "no-answer", detail: "timed out" });
          if (answer === "nothing")
            return ok({
              result: "ok",
              host: "worker-1",
              run: { kind: "none" },
              tail: "",
            } satisfies BaseCheckReply);
          return ok(reply(answer === "pass" ? [] : [CHECK]));
        },
      },
    },
  };
  const pass = async () => {
    const worlds = await tickWorlds(ctx, () => ({
      test: ["stub-test"],
      default_branch: "main",
    }));
    await baseRedPass(store, worlds);
  };
  const hqRan = () => hqRuns.length > 0;
  return { store, calls, ensured, pass, hqRan, origin: ORIGIN };
}

const WORKER = {
  slots: 1,
  repos: { app: [WORKER_ROOT] },
  ssh: { host: "w", user: "u", key: "~/k" },
};
const HQ = { slots: 1 };

describe("the second check of a red main", () => {
  test("goes to a running worker with a clone; a pass ends the record with one main.green", async () => {
    const w = world({ workers: { hq: HQ, w1: WORKER }, answer: "pass" });
    await w.pass();
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]?.alias).toBe("w1");
    expect(w.calls[0]?.req.root).toBe(WORKER_ROOT);
    expect(w.calls[0]?.req.ids).toEqual([CHECK]);
    expect(w.hqRan()).toBe(false);
    expect(w.store.openBaseRed(w.origin)).toHaveLength(0);
    expect(w.store.eventsOfKind("main.green")).toHaveLength(1);
  });

  test("a failure of the named file on the worker leaves the record open", async () => {
    const w = world({ workers: { hq: HQ, w1: WORKER }, answer: "fail" });
    await w.pass();
    expect(w.calls.length).toBeGreaterThan(0);
    expect(w.hqRan()).toBe(false);
    expect(w.store.openBaseRed(w.origin)).toHaveLength(1);
    expect(w.store.eventsOfKind("main.green")).toHaveLength(0);
  });

  const unusable: Kind[] = ["throw", "no-answer", "nothing"];
  for (const answer of unusable) {
    test(`a call that gives ${answer} leaves the record as it was; the next pass calls again`, async () => {
      const w = world({ workers: { hq: HQ, w1: WORKER }, answer });
      await w.pass();
      expect(w.store.openBaseRed(w.origin)).toHaveLength(1);
      expect(w.store.eventsOfKind("main.green")).toHaveLength(0);
      expect(w.hqRan()).toBe(false);
      const first = w.calls.length;
      await w.pass();
      expect(w.calls.length).toBeGreaterThan(first);
    });
  }

  test("with the worker stopped, the tick asks for its start and runs no check on HQ", async () => {
    const w = world({
      workers: {
        hq: HQ,
        w1: {
          ...WORKER,
          provider: { kind: "gce", project: "p", zone: "z", instance: "i", account: "a" },
        },
      },
      power: { w1: "stopped" },
    });
    await w.pass();
    expect(w.ensured).toEqual(["w1"]);
    expect(w.calls).toHaveLength(0);
    expect(w.hqRan()).toBe(false);
    expect(w.store.openBaseRed(w.origin)).toHaveLength(1);
  });

  test("a stopped worker that may not be started still holds the check; HQ runs none", async () => {
    const barred = {
      ...WORKER,
      engineers: false,
      provider: { kind: "gce", project: "p", zone: "z", instance: "i", account: "a" },
    } satisfies NonNullable<Config["machines"]>[string];
    const w = world({ workers: { hq: HQ, w1: barred }, power: { w1: "stopped" } });
    await w.pass();
    expect(w.ensured).toEqual([]);
    expect(w.calls).toHaveLength(0);
    expect(w.hqRan()).toBe(false);
    expect(w.store.openBaseRed(w.origin)).toHaveLength(1);
  });

  test("a running worker is used before a stopped one", async () => {
    const w = world({
      workers: { hq: HQ, w1: WORKER, w2: WORKER },
      power: { w1: "stopped", w2: "running" },
    });
    await w.pass();
    expect(w.calls.map((c) => c.alias)).toEqual(["w2"]);
    expect(w.ensured).toEqual([]);
  });

  test("with no other machine in the config, the check runs on HQ", async () => {
    const w = world({ workers: { hq: HQ } });
    await w.pass();
    expect(w.calls).toHaveLength(0);
    expect(w.hqRan()).toBe(true);
  });

  test("a worker with no clone of the project does not run the check", async () => {
    const w = world({ workers: { hq: HQ, w1: { slots: 1, ssh: WORKER.ssh } } });
    await w.pass();
    expect(w.calls).toHaveLength(0);
    expect(w.hqRan()).toBe(true);
  });
});
