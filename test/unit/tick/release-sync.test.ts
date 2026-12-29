import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { type EscalationLevel, loadConfig } from "../../../src/core/config.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { SessionError, SessionRunner } from "../../../src/sessions/runner.ts";
import { noticeText } from "../../../src/tick/escalate.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const V = "9.9.9";

const never = () => {
  throw new Error("never reached");
};

/** A runner whose only live call is `detach`; each call is recorded. */
class DetachRunner implements SessionRunner {
  readonly calls: string[][] = [];
  readonly seen: { reserved: boolean; launched: boolean }[] = [];
  result: () => Result<void, SessionError> = () => ok(undefined);
  probe: () => { reserved: boolean; launched: boolean } = () => ({
    reserved: false,
    launched: false,
  });
  async detach(argv: readonly string[]): Promise<Result<void, SessionError>> {
    this.calls.push([...argv]);
    this.seen.push(this.probe());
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

function rig(
  o: {
    machines?: string[];
    release?: { sync_machines: string[]; repo?: string };
    tick?: Record<string, unknown>;
    worker?: boolean;
    published?: (repo: string, version: string) => Promise<boolean>;
    config?: Record<string, unknown>;
  } = {},
) {
  const machines: Record<string, unknown> = { hq: { slots: 4 } };
  for (const m of o.machines ?? ["w1"])
    machines[m] = { slots: 2, ssh: { host: "h", user: "u", key: "/k" } };
  const { home, config } = loaded({
    machines,
    tick: { release_project: "p", ...o.tick },
    release: { repo: "o/r", ...o.release },
    ...o.config,
  });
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
  runner.probe = () => ({
    reserved: store.eventsOfKind("tick.sync-attempt").length > 0,
    launched: store.eventsOfKind("tick.sync-launch").length > 0,
  });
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
  const emTold: string[][] = [];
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
        ...(o.published === undefined ? {} : { published: o.published }),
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
      tell: async (argv, before) => {
        before?.();
        // The EM tell of a repeated tick.error is not under test here.
        if (argv[1] === "em") {
          emTold.push([...argv]);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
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
  return { home, store, clock, runner, told, emTold, escalation, pass, release, ev, attempt, end };
}

const ALL_OK: [string, string][] = [
  ["hq", `ok ${V}`],
  ["w1", `ok ${V}`],
];
const FAIL_W1: [string, string][] = [
  ["hq", `installed 9.9.8 -> ${V}`],
  ["w1", "failed: unreachable"],
];

describe("the release sync rule", () => {
  test("starts one attempt, reserves before the launch, and retries after 600 s", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    r.store.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
    await r.pass();
    const [id] = r.ev("tick.sync-attempt").map((d) => d.attempt);
    expect(r.runner.calls).toEqual([["machine", "sync", V, "--attempt", String(id)]]);
    expect(r.runner.seen).toEqual([{ reserved: true, launched: false }]);
    expect(r.ev("tick.sync-launch")).toEqual([
      { attempt: String(id), launched: true, error: null },
    ]);
    r.clock.advance(599_000);
    await r.pass();
    r.clock.advance(1_000);
    await r.pass();
    expect(r.runner.calls.length).toBe(1);
    r.end(String(id), FAIL_W1);
    await r.pass();
    expect(r.runner.calls.length).toBe(2);
  });

  test("waits while the release is not published: no attempt, no flag", async () => {
    const r = rig({ published: async () => false });
    r.release("MOX-1", `Release ${V}`);
    for (let i = 0; i < 4; i++) {
      await r.pass();
      r.clock.advance(400_000);
    }
    expect(r.runner.calls.length).toBe(0);
    expect(r.ev("tick.sync-attempt").length).toBe(0);
    expect(r.ev("tick.flag").length).toBe(0);
  });

  test("launches once the release is published, not before", async () => {
    let up = false;
    const r = rig({ published: async () => up });
    r.release("MOX-1", `Release ${V}`);
    await r.pass();
    r.clock.advance(700_000);
    await r.pass();
    const turned = r.clock.now();
    up = true;
    await r.pass();
    const attempts = r.store.eventsOfKind("tick.sync-attempt");
    expect(attempts.length).toBe(1);
    expect(attempts[0]?.at).toBeGreaterThanOrEqual(turned);
    expect(r.runner.calls).toEqual([
      ["machine", "sync", V, "--attempt", String(attempts[0]?.data.attempt)],
    ]);
    r.clock.advance(1_000);
    await r.pass();
    expect(r.runner.calls.length).toBe(1);
  });

  test("three failed attempts still flag, and the flag pass does not look up the release", async () => {
    let up = true;
    let looked = 0;
    const r = rig({
      published: async () => {
        looked++;
        return up;
      },
    });
    r.release("MOX-1", `Release ${V}`);
    for (let i = 0; i < 3; i++) {
      await r.pass();
      const id = String(r.ev("tick.sync-attempt")[i]?.attempt);
      r.end(id, [
        ["hq", "failed: could not download"],
        ["w1", "failed: could not download"],
      ]);
      r.clock.advance(700_000);
    }
    expect(r.runner.calls.length).toBe(3);
    up = false;
    const before = looked;
    await r.pass();
    expect(r.runner.calls.length).toBe(3);
    expect(looked).toBe(before);
    const flags = r.ev("tick.flag");
    expect(flags.length).toBe(1);
    expect(JSON.stringify(flags[0])).toContain(`machine sync to ${V} failed 3 times`);
  });

  test("a failed lookup is recorded and the attempt launches as before", async () => {
    const r = rig({
      published: async () => {
        throw new Error("network down");
      },
    });
    r.release("MOX-1", `Release ${V}`);
    await r.pass();
    const errors = r.ev("tick.error").filter((d) => d.stage === "published");
    expect(errors.length).toBe(1);
    expect(r.runner.calls.length).toBe(1);
    for (let i = 0; i < 3; i++) {
      if (i > 0) await r.pass();
      r.end(String(r.ev("tick.sync-attempt")[i]?.attempt), [["hq", "failed: x"]]);
      r.clock.advance(700_000);
    }
    await r.pass();
    expect(r.ev("tick.flag").length).toBe(1);
  });

  test("does nothing without a merged Release card, a matching title or the config key", async () => {
    const a = rig();
    a.release("MOX-1", `Release ${V}`, "/r/devd", null);
    await a.pass();
    const b = rig();
    b.release("MOX-1", `Release notes for ${V}`);
    await b.pass();
    const c = rig({ tick: { release_project: undefined } });
    c.release("MOX-1", `Release ${V}`);
    await c.pass();
    expect(a.runner.calls.length + b.runner.calls.length + c.runner.calls.length).toBe(0);
    expect(a.ev("tick.sync-attempt").length).toBe(0);
  });

  test("a tick pass tells the EM once when three cards merged after the release card", async () => {
    const r = rig();
    const counted = () => r.emTold.filter((t) => t[2]?.includes("cards merged since release"));
    r.release("MOX-1", `Release ${V}`, "/r/devd", 100);
    r.release("MOX-2", "Fix a bug", "/r/devd", 101);
    r.release("MOX-3", "Fix a bug", "/r/devd", 102);
    await r.pass();
    expect(counted()).toHaveLength(0);
    r.release("MOX-4", "Fix a bug", "/r/devd", 103);
    await r.pass();
    await r.pass();
    expect(counted()).toHaveLength(1);
    expect(counted()[0]?.[2]).toContain("3 cards");
  });

  test("config refuses a release_project that names no project", () => {
    const res = loaded({ tick: { release_project: "nope" } }).config;
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).toContain("tick.release_project");
  });

  test("picks the newest merged release of the project's repo", async () => {
    const versionOf = async (second: [string, number, string]) => {
      const r = rig();
      r.release("MOX-1", "Release 9.9.9", "/r/devd", 100);
      r.release("MOX-2", "Release 9.9.10", second[2], second[1]);
      await r.pass();
      return r.ev("tick.sync-attempt")[0]?.version;
    };
    expect(await versionOf(["MOX-2", 200, "/r/devd"])).toBe("9.9.10");
    expect(await versionOf(["MOX-2", 50, "/r/devd"])).toBe("9.9.9");
    expect(await versionOf(["MOX-2", 200, "/r/other"])).toBe("9.9.9");
  });

  test("runs only in the pass of the release project", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    await r.pass("o");
    expect(r.runner.calls.length).toBe(0);
    await r.pass("p");
    expect(r.runner.calls.length).toBe(1);
  });

  test("an installed HQ and a covered fleet start nothing; a hand-installed HQ still needs w1", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    r.attempt("a1");
    r.end("a1", ALL_OK);
    r.clock.advance(600_000);
    await r.pass("p", V);
    expect(r.runner.calls.length).toBe(0);
    const h = rig();
    h.release("MOX-1", `Release ${V}`);
    await h.pass("p", V);
    expect(h.runner.calls.length).toBe(1);
  });

  test("a stopped worker is not needed until its record says running", async () => {
    const r = rig({ machines: ["w1", "w2"] });
    r.release("MOX-1", `Release ${V}`);
    r.store.setMachinePower({ machine: "w2", state: "stopped", changed_at: 1, idle_polls: 0 });
    r.attempt("a1");
    r.end("a1", [
      ["hq", `ok ${V}`],
      ["w1", `installed 0.0.1 -> ${V}`],
      ["w2", "skipped (stopped)"],
    ]);
    r.clock.advance(600_000);
    // The stopped-worker notice is the accepted behaviour; any other flag still fails the test.
    const others = (await r.pass("p", V)).filter((f) => !f.key.startsWith("machine-stopped:"));
    expect(others).toEqual([]);
    expect(r.runner.calls.length).toBe(0);
    r.store.setMachinePower({ machine: "w2", state: "running", changed_at: 2, idle_polls: 0 });
    await r.pass("p", V);
    expect(r.runner.calls.length).toBe(1);
  });

  test("HQ itself must be on the version; incomplete or invalid results count as failed", async () => {
    const stale = rig({ machines: ["w1", "w2"] });
    stale.release("MOX-1", `Release ${V}`);
    stale.attempt("a1");
    stale.end("a1", [
      ["hq", `ok ${V}`],
      ["w1", `ok ${V}`],
      ["w2", `ok ${V}`],
    ]);
    stale.clock.advance(600_000);
    await stale.pass("p", "9.9.8");
    expect(stale.runner.calls.length).toBe(1);

    const cases: [string, string][][] = [
      [["hq", `ok ${V}`]],
      [],
      [
        ["hq", `ok ${V}`],
        ["w1", "skipped (HQ failed)"],
        ["w2", `ok ${V}`],
      ],
      [
        ["hq", `ok ${V}`],
        ["w1", "something else"],
        ["w2", `ok ${V}`],
      ],
    ];
    for (const results of cases) {
      const r = rig({ machines: ["w1", "w2"] });
      r.release("MOX-1", `Release ${V}`);
      for (const id of ["a1", "a2", "a3"]) {
        r.attempt(id);
        r.end(id, results);
        r.clock.advance(600_000);
      }
      const flags = await r.pass("p", V);
      expect(flags.map((f) => f.text.startsWith(`machine sync to ${V} failed 3 times: `))).toEqual([
        true,
      ]);
      expect(r.runner.calls.length).toBe(0);
    }
  });

  test("an event of another version does not cover; an older event of this version does", async () => {
    const r = rig({ machines: ["w1", "w2"] });
    r.release("MOX-1", `Release ${V}`);
    r.store.setMachinePower({ machine: "w2", state: "stopped", changed_at: 1, idle_polls: 0 });
    r.end(
      null,
      [
        ["hq", "ok 9.9.8"],
        ["w1", "ok 9.9.8"],
      ],
      "9.9.8",
    );
    await r.pass("p", V);
    expect(r.runner.calls.length).toBe(1);

    const c = rig({ machines: ["w1", "w2"] });
    c.release("MOX-1", `Release ${V}`);
    c.end(null, [
      ["hq", `ok ${V}`],
      ["w1", `ok ${V}`],
      ["w2", `ok ${V}`],
    ]);
    c.attempt("a1");
    c.end("a1", [
      ["hq", `ok ${V}`],
      ["w1", "failed: unreachable"],
      ["w2", `ok ${V}`],
    ]);
    c.clock.advance(600_000);
    await c.pass("p", V);
    expect(c.runner.calls.length).toBe(0);
  });

  test("a launch error or a thrown launch is recorded and counts as failed", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    r.runner.result = () => err({ kind: "detach-failed", detail: "no tmux" });
    await r.pass();
    const [launch] = r.ev("tick.sync-launch");
    expect(launch?.launched).toBe(false);
    expect(String(launch?.error)).toContain("no tmux");
    r.clock.advance(600_000);
    r.runner.result = () => {
      throw new Error("boom");
    };
    await r.pass();
    expect(r.ev("tick.sync-launch")[1]).toMatchObject({ launched: false, error: "boom" });
    expect(r.runner.calls.length).toBe(2);
  });

  test("a reservation with no launch event blocks for 1800 s, then counts as failed", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    r.store.appendEvent("tick.sync-attempt", { version: V, attempt: "a1" });
    r.clock.advance(1_799_000);
    await r.pass();
    expect(r.runner.calls.length).toBe(0);
    r.clock.advance(1_000);
    await r.pass();
    expect(r.runner.calls.length).toBe(1);
  });

  test("an attempt with no end is open until 1800 s, then failed", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    r.attempt("a1");
    r.clock.advance(1_799_000);
    await r.pass();
    expect(r.runner.calls.length).toBe(0);
    r.clock.advance(1_000);
    await r.pass();
    expect(r.runner.calls.length).toBe(1);
  });

  test("three failures stop the retries and raise one flag, told once to the TL", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    const first = r.store.appendEvent("tick.sync-attempt", { version: V, attempt: "a1" });
    r.store.appendEvent("tick.sync-launch", { attempt: "a1", launched: true, error: null });
    r.end("a1", FAIL_W1);
    for (const id of ["a2", "a3"]) {
      r.clock.advance(600_000);
      r.attempt(id);
      r.end(id, FAIL_W1);
    }
    r.clock.advance(600_000);
    const line = `machine sync to ${V} failed 3 times: w1: failed: unreachable`;
    expect(await r.pass()).toEqual([{ card: "MOX-1", key: `sync:${V}:${first}`, text: line }]);
    expect(r.runner.calls.length).toBe(0);
    expect(noticeText(line)).toBe(`devd tick: ${line}`);
    for (let i = 0; i < 5; i++) await r.pass();
    expect(r.told).toEqual([["tell", "tl:p", `devd tick: ${line}`]]);
    expect(r.runner.calls.length).toBe(0);
  });

  test("with escalate_to owner the owner gets the notice instead", async () => {
    const r = rig();
    r.escalation.to = ["owner"];
    r.release("MOX-1", `Release ${V}`);
    for (const id of ["a1", "a2", "a3"]) {
      r.attempt(id);
      r.end(id, FAIL_W1);
      r.clock.advance(600_000);
    }
    await r.pass();
    await r.pass();
    const line = `machine sync to ${V} failed 3 times: w1: failed: unreachable`;
    expect(r.told).toEqual([
      ["tell", "owner", `devd tick: ${line}`, "--class", "BLOCKED", "--owner-must-clear"],
    ]);
  });

  test("an offline worker is not a failure, and the tick does not relaunch for it", async () => {
    const rows = (w: string): [string, string][] => [
      ["hq", `ok ${V}`],
      ["x", "skipped (stopped)"],
      ["w", w],
    ];
    const flagsAfter = async (w: string) => {
      const r = rig({ machines: ["w", "x"] });
      r.release("MOX-1", `Release ${V}`);
      // x runs, so it stays needed and each pass reaches the failure check.
      r.store.setMachinePower({ machine: "x", state: "running", changed_at: 1, idle_polls: 0 });
      for (const id of ["a1", "a2", "a3"]) {
        r.attempt(id);
        r.end(id, rows(w));
        r.clock.advance(600_000);
      }
      await r.pass("p", V);
      return r.ev("tick.flag").length;
    };
    expect(await flagsAfter("skipped (offline)")).toBe(0);
    expect(await flagsAfter("failed: unreachable")).toBe(1);

    const b = rig({ machines: ["w"] });
    b.release("MOX-1", `Release ${V}`);
    b.attempt("a1");
    b.end("a1", [
      ["hq", `ok ${V}`],
      ["w", "skipped (offline)"],
    ]);
    b.clock.advance(600_000);
    await b.pass("p", V);
    expect(b.ev("tick.sync-attempt").length).toBe(1);
    expect(b.runner.calls.length).toBe(0);
  });

  test("a person's own run ends the streak; three more failures give a new key and a new notice", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    for (const id of ["a1", "a2", "a3"]) {
      r.attempt(id);
      r.end(id, FAIL_W1);
      r.clock.advance(600_000);
    }
    const keyOf = (flags: readonly { key: string }[]) => flags[0]?.key;
    const k1 = keyOf(await r.pass());
    expect(r.told.length).toBe(1);
    r.end(null, FAIL_W1);
    await r.pass();
    expect(r.runner.calls.length).toBe(1);
    const fourth = r.ev("tick.sync-attempt").at(-1)?.attempt;
    r.end(String(fourth), FAIL_W1);
    for (const id of ["b2", "b3"]) {
      r.clock.advance(600_000);
      r.attempt(id);
      r.end(id, FAIL_W1);
    }
    r.clock.advance(600_000);
    const k2 = keyOf(await r.pass());
    expect(k2).toBeDefined();
    expect(k2).not.toBe(k1);
    expect(r.runner.calls.length).toBe(1);
    expect(r.told.length).toBe(2);
  });

  test("a failed attempt waits 600 s before the next, not 599 s", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${V}`);
    r.attempt("a1");
    r.end("a1", FAIL_W1);
    r.clock.advance(599_000);
    await r.pass();
    expect(r.runner.calls.length).toBe(0);
    r.clock.advance(1_000);
    await r.pass();
    expect(r.runner.calls.length).toBe(1);
  });

  test("the flag detail for launch failures and for no result", async () => {
    const launch = rig();
    launch.release("MOX-1", `Release ${V}`);
    launch.runner.result = () => {
      throw new Error("boom");
    };
    for (let i = 0; i < 3; i++) {
      await launch.pass();
      launch.clock.advance(600_000);
    }
    expect((await launch.pass())[0]?.text).toBe(
      `machine sync to ${V} failed 3 times: launch failed: boom`,
    );
    const quiet = rig();
    quiet.release("MOX-1", `Release ${V}`);
    for (const id of ["a1", "a2", "a3"]) {
      quiet.attempt(id);
      quiet.clock.advance(1_800_000);
    }
    expect((await quiet.pass())[0]?.text).toBe(
      `machine sync to ${V} failed 3 times: no result after 1800 s`,
    );
  });
});

test("release sync waits for a machine that sync_machines omits", async () => {
  const r = rig({ machines: ["w1", "w2"], release: { sync_machines: ["hq", "w1"] } });
  r.release("MOX-1", `Release ${V}`);
  r.end(null, [
    ["hq", `ok ${V}`],
    ["w1", `ok ${V}`],
  ]);
  await r.pass("p", V);
  expect(r.runner.calls).toHaveLength(1);
});

test("release sync launches for an uncovered selected machine", async () => {
  const r = rig({ machines: ["w1", "w2"], release: { sync_machines: ["hq", "w1"] } });
  r.release("MOX-1", `Release ${V}`);
  await r.pass("p", V);
  expect(r.runner.calls).toHaveLength(1);
  expect(r.runner.calls[0]?.slice(0, 3)).toEqual(["machine", "sync", V]);
});

test("a changed selection does not turn old successful attempts into failures", async () => {
  const r = rig({ machines: ["w1", "w2"], release: { sync_machines: ["hq", "w1", "w2"] } });
  r.release("MOX-1", `Release ${V}`);
  for (const id of ["a1", "a2", "a3"]) {
    r.attempt(id);
    r.end(id, [
      ["hq", `ok ${V}`],
      ["w1", `ok ${V}`],
    ]);
    r.clock.advance(600_000);
  }
  await r.pass("p", V);
  expect(r.runner.calls).toHaveLength(1);
});

test("missing results in selected attempts still stop after three failures", async () => {
  const r = rig({ machines: ["w1", "w2"], release: { sync_machines: ["hq", "w1"] } });
  r.release("MOX-1", `Release ${V}`);
  for (const id of ["a1", "a2", "a3"]) {
    r.store.appendEvent("tick.sync-attempt", {
      version: V,
      attempt: id,
      machines: ["hq", "w1", "w2"],
    });
    r.end(id, [["hq", `ok ${V}`]]);
    r.clock.advance(600_000);
  }
  const flags = await r.pass("p", V);
  expect(flags.some((f) => f.text.includes("failed 3 times"))).toBe(true);
  expect(r.runner.calls).toHaveLength(0);
});

test("an unfinished attempt for a previous selection prevents a second launch", async () => {
  const r = rig({ machines: ["w1", "w2"], release: { sync_machines: ["hq", "w2"] } });
  r.release("MOX-1", `Release ${V}`);
  r.store.appendEvent("tick.sync-attempt", { version: V, attempt: "a1", machines: ["hq", "w1"] });
  await r.pass("p", V);
  expect(r.runner.calls).toHaveLength(0);
});

test("tick launch and machine command contact every configured machine", async () => {
  const r = rig({ machines: ["w1", "w2"], release: { sync_machines: ["hq", "w1"] } });
  r.release("MOX-1", `Release ${V}`);
  await r.pass("p", V);
  const args = r.runner.calls[0];
  expect(args?.slice(0, 3)).toEqual(["machine", "sync", V]);
  const calls: string[] = [];
  const installs: string[] = [];
  const cleanups: string[] = [];
  const reads: Record<string, number> = {};
  const deps: CliDeps = {
    clock: r.clock,
    env: { HOME: r.home },
    cwd: r.home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never,
    reviewer: never,
    verifyResults: storedVerifyResults,
    runner: never,
    git: gitRunner,
    codeHost: never,
    readStdin: async () => "",
    version: V,
    transport: {
      async exec(machine, argv) {
        if (argv[0] === "sh") {
          // The read of the worker's config is the project key copy, not a disk cleanup.
          if (argv[4] !== "~/.devd/config.json") cleanups.push(machine);
          return ran(0);
        }
        calls.push(machine);
        if (argv[0] === "env") {
          installs.push(machine);
          return ran(0);
        }
        if (argv[0] === "claude") return ran(0, `  ❯ devd-next@devd-next\n    Version: ${V}\n`);
        const count = reads[machine] ?? 0;
        reads[machine] = count + 1;
        return ran(0, `${count === 0 ? "9.9.8" : V}\n`);
      },
    },
  };
  const { machineCommand } = await import("../../../src/cli/machine.ts");
  expect(await machineCommand(args?.slice(1) ?? [], deps)).toBe(0);
  expect([...new Set(calls)]).toEqual(["hq", "w1", "w2"]);
  expect(installs).toEqual(["hq", "w1", "w2"]);
  // The disk cleanup is not part of a release: every machine gets it.
  expect(cleanups).toEqual(["hq", "w1", "w2"]);
});

test("removing selection does not turn scoped successes into failures", async () => {
  const r = rig({ machines: ["w1"] });
  r.release("MOX-1", `Release ${V}`);
  for (const id of ["a1", "a2", "a3"]) {
    r.store.appendEvent("tick.sync-attempt", { version: V, attempt: id, machines: ["hq"] });
    r.end(id, [["hq", `ok ${V}`]]);
    r.clock.advance(600_000);
  }
  await r.pass("p", V);
  expect(r.runner.calls).toHaveLength(1);
});

describe("a repo whose landings deploy (release.mode merge)", () => {
  test("three passes send no release tell and start no machine sync; mode auto on the same store sends both tells and starts the sync", async () => {
    const repo = tempDir();
    mkdirSync(join(repo, ".devd"));
    const mode = (m: string) =>
      writeFileSync(
        join(repo, ".devd", "config.json"),
        JSON.stringify({ lint: ["l"], test: ["t"], test_report: "r.xml", release: { mode: m } }),
      );
    mode("merge");
    const r = rig({
      config: {
        connections: {
          c: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "K",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo, connection: "c" } },
      },
    });
    r.release("MOX-1", "Release 1.2.3", repo, 100);
    for (const [i, id] of ["MOX-2", "MOX-3", "MOX-4", "MOX-5"].entries())
      r.release(id, `Card ${i}`, repo, 200 + i);
    r.store.setMachinePower({ machine: "w1", state: "running", changed_at: 1, idle_polls: 0 });
    const due = () => r.told.filter((t) => t[2]?.includes("a release is due"));
    const counted = () => r.emTold.filter((t) => t[2]?.includes("cards merged since release card"));
    const syncs = () => r.runner.calls.filter((c) => c[0] === "machine" && c[1] === "sync");
    for (let pass = 0; pass < 3; pass++) {
      await r.pass("p", "1.2.2");
      r.clock.advance(700_000);
    }
    expect(due()).toEqual([]);
    expect(counted()).toEqual([]);
    expect(syncs()).toEqual([]);
    expect(r.ev("tick.sync-attempt")).toEqual([]);
    expect(r.ev("release.count-told")).toEqual([]);

    mode("auto");
    await r.pass("p", "1.2.2");
    expect(due()).toEqual([
      [
        "tell",
        "tl:p",
        "devd tick: a release is due: 4 cards merged since the last release: MOX-2, MOX-3, MOX-4, MOX-5",
      ],
    ]);
    expect(counted()).toEqual([
      ["tell", "em", "devd tick: 4 cards merged since release card MOX-1; a release may be due"],
    ]);
    expect(syncs().map((c) => c.slice(0, 3))).toEqual([["machine", "sync", "1.2.3"]]);
  });
});
