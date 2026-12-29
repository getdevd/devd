import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type EscalationLevel, loadConfig } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok, type Result } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { tempDir } from "../../helpers/tmp.ts";

const V = "9.9.9";

const never = () => {
  throw new Error("never reached");
};

/** A runner whose only live call is `detach`; each call is recorded. */
class DetachRunner implements SessionRunner {
  readonly calls: string[][] = [];
  result: () => Result<void, SessionError> = () => ok(undefined);
  async detach(argv: readonly string[]): Promise<Result<void, SessionError>> {
    this.calls.push([...argv]);
    return this.result();
  }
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
  once = never;
  sendKeys = never;
}

function loaded(extra: Record<string, unknown>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const path = join(home, ".devd", "config.json");
  writeFileSync(
    path,
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      projects: { o: { repo: "/r/other" }, p: { repo: "/r/devd" } },
      ...extra,
    }),
  );
  return { home, config: loadConfig(path) };
}

function rig(o: { machines?: string[]; tick?: Record<string, unknown>; worker?: boolean } = {}) {
  const machines: Record<string, unknown> = { hq: { slots: 4 } };
  for (const m of o.machines ?? ["w1"])
    machines[m] = { slots: 2, ssh: { host: "h", user: "u", key: "/k" } };
  const { home, config } = loaded({ machines, tick: { release_project: "p", ...o.tick } });
  expect(config.ok).toBe(true);
  if (!config.ok) throw new Error("config refused");
  const clock = new FakeClock(1_000_000);
  const runner = new DetachRunner();
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
  };
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) throw new Error(opened.error);
  const life = opened.value;
  const store = life.store;
  const noCommand = async () => ({ exitCode: 1, stdout: "", stderr: "" });
  store.insertSession({
    session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "tl",
    cwd: "/w",
    status: "running",
    started_at: 1_000,
  });
  const told: string[][] = [];
  const escalation: { to: EscalationLevel[]; afterTicks: number } = { to: ["tl"], afterTicks: 3 };
  const pass = async (project = "p", version = "9.9.8") => {
    const ctx: TickCtx = {
      config: o.worker
        ? { ...config.value, hq: { host: "h", user: "u", key: "/k" } }
        : config.value,
      tracker: never,
      unlocked: (body) => body(),
      lockLost: null,
      store,
      life,
      version,
      env: {},
      seams: {
        scan: noCommand,
        raiseCap: noCommand,
        spawn: noCommand,
        worker: {
          live: async () => {
            throw new Error("no worker");
          },
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
      },
      escalation,
      tell: async (argv) => {
        told.push([...argv]);
        return { exitCode: 0, stdout: "typed", stderr: "" };
      },
      tally: newTally(),
      resumed: { landed: false },
      failed: false,
    };
    return tickProject(project, ctx, produceRules);
  };
  const release = (
    card: string,
    title: string,
    repo = "/r/devd",
    mergeTime: number | null = 100,
  ) => {
    store.upsertCard({
      card_id: CardId.parse(card),
      repo,
      card_class: null,
      spawn_time: null,
      merge_time: mergeTime,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
    store.saveCardText({
      card_id: LinearId.parse(card),
      connection: "c",
      title,
      description: "",
      saved_at: 1,
    });
  };
  const ev = (kind: string) => store.eventsOfKind(kind).map((e) => e.data);
  const attempt = (id: string, version = V) => {
    store.appendEvent("tick.sync-attempt", { version, attempt: id });
    store.appendEvent("tick.sync-launch", { attempt: id, launched: true, error: null });
  };
  const end = (id: string | null, results: [string, string][], version = V) =>
    store.appendEvent("machine.sync", {
      version,
      attempt: id,
      results: results.map(([machine, result]) => ({ machine, result })),
    });
  return { store, clock, runner, told, escalation, pass, release, ev, attempt, end };
}

const W = "0.8.25";
const NEWER = "0.8.26";

function covered(r: ReturnType<typeof rig>, wanted: string, result = `ok ${wanted}`) {
  r.release("MOX-1", `Release ${wanted}`);
  r.store.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
  r.end(null, [["w1", result]], wanted);
}

describe("the release sync rule with a newer HQ", () => {
  test("starts nothing when HQ is newer than the wanted release", async () => {
    const r = rig();
    covered(r, W);
    await r.pass("p", NEWER);
    expect(r.runner.calls.length).toBe(0);
  });

  test("syncs once when HQ is older, comparing numbers", async () => {
    const r = rig();
    covered(r, W);
    await r.pass("p", "0.8.24");
    expect(r.runner.calls.length).toBe(1);
    const id = String(r.ev("tick.sync-attempt")[0]?.attempt);
    expect(r.runner.calls).toEqual([["machine", "sync", W, "--attempt", id]]);
    const s = rig();
    covered(s, "0.8.10");
    await s.pass("p", "0.8.9");
    expect(s.runner.calls.length).toBe(1);
  });

  test.each([
    ["0.8.10", "0.8.9", 0],
    ["0.9.0", "0.8.25", 0],
    ["1.0.0", "0.99.0", 0],
    ["0.8.9", "0.8.10", 1],
    ["0.99.0", "1.0.0", 1],
  ])("HQ %s with wanted %s starts %d syncs", async (tick, wanted, calls) => {
    const r = rig();
    covered(r, wanted);
    await r.pass("p", tick);
    expect(r.runner.calls.length).toBe(calls);
  });

  test("a kept worker is covered and adds no failure to the streak", async () => {
    const r = rig();
    covered(r, W, `kept ${NEWER} (newer than ${W})`);
    await r.pass("p", NEWER);
    expect(r.runner.calls.length).toBe(0);
  });

  test("a kept worker is left out of the failed-attempt line", async () => {
    const r = rig({ machines: ["w1", "w2"] });
    r.release("MOX-1", `Release ${W}`);
    for (const m of ["w1", "w2"])
      r.store.setMachinePower({ machine: m, state: "running", changed_at: 1, idle_polls: 0 });
    for (const id of ["a1", "a2", "a3"]) {
      r.attempt(id, W);
      r.end(
        id,
        [
          ["hq", `ok ${W}`],
          ["w1", `kept ${NEWER} (newer than ${W})`],
          ["w2", "failed: x"],
        ],
        W,
      );
      r.clock.advance(600_000);
    }
    const flags = await r.pass("p", NEWER);
    expect(flags.map((f) => f.text)).toEqual([
      `machine sync to ${W} failed 3 times: w2: failed: x`,
    ]);
    expect(r.runner.calls.length).toBe(0);
  });

  test("an attempt that kept a worker ends the streak and allows a retry", async () => {
    const r = rig({ machines: ["w1", "w2"] });
    r.release("MOX-1", `Release ${W}`);
    for (const m of ["w1", "w2"])
      r.store.setMachinePower({ machine: m, state: "running", changed_at: 1, idle_polls: 0 });
    const kept: [string, string] = ["w1", `kept ${NEWER} (newer than ${W})`];
    const rows = (w2: string): [string, string][] => [["hq", `ok ${W}`], kept, ["w2", w2]];
    r.attempt("a1", W);
    r.end("a1", rows("failed: x"), W);
    r.attempt("a2", W);
    r.end("a2", rows("failed: x"), W);
    r.attempt("a3", W);
    r.end("a3", rows("skipped (stopped)"), W);
    r.clock.advance(600_000);
    const flags = await r.pass("p", NEWER);
    expect(flags).toEqual([]);
    expect(r.runner.calls.length).toBe(1);
  });

  test("a failed worker is not covered", async () => {
    const r = rig();
    covered(r, W, "failed: x");
    await r.pass("p", NEWER);
    expect(r.runner.calls.length).toBe(1);
  });
});
