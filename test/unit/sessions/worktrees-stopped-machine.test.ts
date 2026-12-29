/** A git call to a machine that is stopped or stopping makes no ssh call. */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { MachinePowerRow } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { bringToTip } from "../../../src/sessions/worktrees.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

const never = () => {
  throw new Error("never reached");
};

const STATES: MachinePowerRow["state"][] = ["stopped", "stopping"];
const Line = z.looseObject({ call: z.string() });

/** A runner that is never used. */
class IdleRunner implements SessionRunner {
  pane = never;
  activity = never;
  start = never;
  resume = never;
  stop = never;
  status = never;
  usage = never;
  buckets = never;
  idle = never;
  machineSessions = never;
  outsideWork = never;
  detach = never;
  once = never;
  sendKeys = never;
}

const ROW = {
  card_id: "A-1",
  machine: "wk-three",
  path: "/w/A-1",
  clone_root: "/c/p",
  branch: "A-1",
  created_at: 1,
};

function setup() {
  const home = tempDir("devd-stopped-git-");
  mkdirSync(join(home, ".devd"));
  const logPath = join(home, "devd.log");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      log_path: logPath,
      machines: {
        hq: { slots: 4 },
        "wk-three": { slots: 2, ssh: { host: "f3.example", user: "devd", key: "/k" } },
      },
      projects: { p: { repo: "/repo/p" } },
    }),
  );
  const calls: string[][] = [];
  const transport: Transport = {
    exec: async (_machine, argv) => {
      calls.push([...argv]);
      return ok({
        exitCode: 1,
        stdout: "",
        stderr: "",
        pid: 1,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 0,
      });
    },
  };
  const deps: CliDeps = {
    clock: new FakeClock(5_000),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    transport,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: () => new IdleRunner(),
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
  };
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) throw new Error(opened.error);
  const life = opened.value;
  const records = () =>
    (existsSync(logPath) ? readFileSync(logPath, "utf8") : "")
      .split("\n")
      .filter((l) => l.includes("tick_call"))
      .map((l) => Line.parse(JSON.parse(l)));
  const power = (state: MachinePowerRow["state"]) =>
    life.store.setMachinePower({ machine: "wk-three", state, changed_at: 1, idle_polls: 0 });
  return { life, calls, records, power };
}

describe("git on a machine that is not running", () => {
  for (const state of STATES) {
    test(`${state}: no transport call, one skip record, a message naming both`, async () => {
      const t = setup();
      t.power(state);
      const git = t.life.gitOn?.("wk-three");
      if (git === undefined) throw new Error("no gitOn");
      const why = await bringToTip(ROW, git);
      expect(why).toContain("wk-three");
      expect(why).toContain(state);
      expect(t.calls).toEqual([]);
      expect(t.records().map((r) => r.call)).toEqual(["git.stopped:wk-three"]);
    });
  }

  test("running and unrecorded machines are called as before", async () => {
    const t = setup();
    const git = t.life.gitOn?.("wk-three");
    if (git === undefined) throw new Error("no gitOn");
    await bringToTip(ROW, git);
    const unrecorded = t.calls.length;
    expect(unrecorded).toBeGreaterThan(0);
    t.power("running");
    await bringToTip(ROW, git);
    expect(t.calls.length).toBeGreaterThan(unrecorded);
    expect(t.records()).toEqual([]);
  });

  test("verifyLanded with a stopped worker: one skipped read, no ssh, the checkout stays", async () => {
    const t = setup();
    t.power("stopped");
    const w = world();
    w.land(C1);
    w.land(C2);
    // A checkout of the older landing on the stopped worker: the pass tries to remove it.
    w.store.appendEvent("verifier.checkout", {
      card: "A-1",
      machine: "wk-three",
      suffix: "1",
      clone: "/c/p",
      path: "/c/p/.devd/verifier/A-1",
      commit: C1,
    });
    Object.assign(w.ctx.life, { gitOn: t.life.gitOn });
    await w.run();
    expect(t.calls).toEqual([]);
    expect(t.records().map((r) => r.call)).toEqual(["git.stopped:wk-three"]);
    expect(w.store.eventsOfKind("verifier.removed")).toEqual([]);
  });
});
