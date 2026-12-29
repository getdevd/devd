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
  const noCommand = async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" });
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
  const attempt = (id: string, version: string) => {
    store.appendEvent("tick.sync-attempt", { version, attempt: id });
    store.appendEvent("tick.sync-launch", { attempt: id, launched: true, error: null });
  };
  const end = (id: string | null, results: [string, string][], version: string) =>
    store.appendEvent("machine.sync", {
      version,
      attempt: id,
      results: results.map(([machine, result]) => ({ machine, result })),
    });
  return { store, clock, runner, told, escalation, pass, release, ev, attempt, end };
}

import { syncMachine } from "../../../src/machines/sync.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { ran } from "../../helpers/fake-transport.ts";

const OLD = "9.9.1";

/** Appends `n` passes, the first `errors` of them each preceded by one `tick.error`. */
function runs(r: ReturnType<typeof rig>, n: number, errors: number) {
  for (let i = 0; i < n; i++) {
    if (i < errors) r.store.appendEvent("tick.error", { project: "p", stage: "x", error: `e${i}` });
    r.store.appendEvent("tick.run", { project: "p" });
  }
}

const gates = (r: ReturnType<typeof rig>) => r.ev("release.gate");

/** The versions that a reject made rejected, read from the verdict events. */
const rejectedVersions = (r: ReturnType<typeof rig>) =>
  new Set(
    gates(r)
      .filter((g) => g.verdict === "reject")
      .flatMap((g) => (Array.isArray(g.span) ? g.span : [])),
  );

/** A rig with the baseline OLD accepted after 100 passes with `before` errors. */
async function start(before = 1) {
  const r = rig();
  r.release("MOX-1", `Release ${OLD}`, "/r/devd", 100);
  runs(r, 99, before);
  await r.pass("p", OLD);
  const id = r.store.eventsOfKind("tick.sync-attempt").at(-1)?.data.attempt;
  r.end(
    typeof id === "string" ? id : null,
    [
      ["hq", `ok ${OLD}`],
      ["w1", `ok ${OLD}`],
    ],
    OLD,
  );
  r.clock.advance(600_000);
  return r;
}

/** Installs `version`, then adds passes so that exactly `n` passes hold the install, `errors` errors. */
async function install(
  r: Awaited<ReturnType<typeof start>>,
  version: string,
  n: number,
  errors: number,
) {
  await r.pass("p", version);
  runs(r, n - 1, errors);
}

describe("the release gate verdict", () => {
  test.each([
    [30, "accept"],
    [31, "reject"],
  ])("100 passes with 1 error before and %d errors after is %s", async (errors, verdict) => {
    const r = await start(1);
    await install(r, "9.9.2", 100, errors);
    expect(gates(r)).toEqual([]);
    await r.pass("p", "9.9.2");
    const g = gates(r);
    expect(g.length).toBe(1);
    expect(g[0]?.verdict).toBe(verdict);
    expect(g[0]?.span).toEqual(["9.9.2"]);
    expect(g[0]?.before).toEqual({ passes: 100, errors: 1, rate: 1 });
    expect(g[0]?.after).toEqual({ passes: 100, errors: errors, rate: errors });
  });

  test("90 errors against 40 before is accepted: not 3 times as many", async () => {
    const r = await start(40);
    await install(r, "9.9.2", 100, 90);
    await r.pass("p", "9.9.2");
    expect(gates(r)[0]?.verdict).toBe("accept");
  });

  test("99 passes after the install write no verdict, 100 write one", async () => {
    const r = await start(1);
    await install(r, "9.9.2", 99, 50);
    await r.pass("p", "9.9.2");
    await r.pass("p", "9.9.2");
    expect(gates(r).length).toBe(1);
    const q = await start(1);
    await install(q, "9.9.2", 98, 50);
    await q.pass("p", "9.9.2");
    expect(gates(q)).toEqual([]);
  });

  test("a pass raises no error of its own in the rig", async () => {
    const r = await start(1);
    expect(r.ev("tick.error").length).toBe(1);
  });
});

describe("the pin-back", () => {
  async function rejected() {
    const r = await start(1);
    r.release("MOX-2", "Release 9.9.2", "/r/devd", 200);
    r.release("MOX-3", "Release 9.9.3", "/r/devd", 300);
    await r.pass("p", "9.9.2");
    runs(r, 5, 0);
    await r.pass("p", "9.9.3");
    runs(r, 93, 80);
    await r.pass("p", "9.9.3");
    return r;
  }

  test("a rejected span of two is rejected whole and syncs to the accepted release", async () => {
    const r = await rejected();
    expect(gates(r).map((g) => g.verdict)).toEqual(["reject"]);
    expect([...rejectedVersions(r)].sort()).toEqual(["9.9.2", "9.9.3"]);
    r.runner.calls.length = 0;
    await r.pass("p", "9.9.3");
    expect(r.runner.calls.map((c) => c[2])).toEqual([OLD]);
  });

  test("after the pin-back no pass syncs a rejected version and the target is not judged", async () => {
    const r = await rejected();
    r.runner.calls.length = 0;
    await r.pass("p", "9.9.3");
    const calls = r.runner.calls.length;
    for (let i = 0; i < 20; i++) await r.pass("p", OLD);
    expect(r.runner.calls.length).toBe(calls);
    expect(r.runner.calls.some((c) => c[2] === "9.9.2" || c[2] === "9.9.3")).toBe(false);
    runs(r, 120, 100);
    await r.pass("p", OLD);
    expect(gates(r).length).toBe(1);
  });

  test("a new release card launches its sync", async () => {
    const r = await rejected();
    for (let i = 0; i < 3; i++) await r.pass("p", OLD);
    r.release("MOX-4", "Release 9.9.4", "/r/devd", 400);
    await r.pass("p", OLD);
    expect(r.runner.calls.at(-1)?.[2]).toBe("9.9.4");
  });

  test("sync replaces a rejected binary and keeps a newer one that is not rejected", async () => {
    const run = (found: string, rejected: string[]) => {
      const reads = [found, OLD];
      const transport: Transport = {
        async exec(_m, argv) {
          if (argv[0] === "gh") return ran(127);
          const plugin = `  ❯ devd-next@devd-next\n    Version: ${OLD}\n`;
          const out =
            argv[0] === "devd" ? (reads.shift() ?? "") : argv[0] === "claude" ? plugin : "";
          return ran(0, out);
        },
      };
      const store = { getMachinePower: () => null, liveSessions: () => [] };
      return syncMachine("w1", OLD, {
        transport,
        store,
        rejected: new Set(rejected),
        pluginId: "devd-next@devd-next",
        releaseRepo: "o/r",
      });
    };
    expect(await run("9.9.3", ["9.9.3"])).toBe(`installed 9.9.3 -> ${OLD}`);
    expect(await run("9.9.3", [])).toBe(`kept 9.9.3 (newer than ${OLD})`);
  });
});

describe("the schema of a pin-back", () => {
  const schemaRig = async (record: boolean, from: number, to: number) => {
    const r = rig();
    r.release("MOX-1", `Release ${OLD}`, "/r/devd", 100);
    runs(r, 99, 1);
    r.store.appendEvent("release.installed", {
      version: OLD,
      schema: record ? to : null,
      accepted: true,
    });
    runs(r, 1, 0);
    r.release("MOX-2", "Release 9.9.2", "/r/devd", 200);
    r.store.appendEvent("release.installed", { version: "9.9.2", schema: from });
    runs(r, 100, 90);
    await r.pass("p", "9.9.2");
    r.runner.calls.length = 0;
    return r;
  };

  test("a different schema pins nothing and raises one blocker with both schemas", async () => {
    const r = await schemaRig(true, 134, 133);
    for (let i = 0; i < 4; i++) await r.pass("p", "9.9.2");
    expect(gates(r).map((g) => g.verdict)).toEqual(["reject"]);
    expect(r.runner.calls).toEqual([]);
    const flags = r.ev("tick.flag").filter((f) => String(f.key).startsWith("release-gate:schema"));
    expect(flags.length).toBe(1);
    expect(String(flags[0]?.text)).toContain("134");
    expect(String(flags[0]?.text)).toContain("133");
    expect(rejectedVersions(r).has("9.9.2")).toBe(true);
  });

  test("a target with no install record is the same", async () => {
    const r = await schemaRig(false, 134, 133);
    for (let i = 0; i < 4; i++) await r.pass("p", "9.9.2");
    expect(r.runner.calls).toEqual([]);
    const flags = r.ev("tick.flag").filter((f) => String(f.key).startsWith("release-gate:schema"));
    expect(flags.length).toBe(1);
    expect(rejectedVersions(r).has("9.9.2")).toBe(true);
  });

  test("an equal schema pins back", async () => {
    const r = await schemaRig(true, 133, 133);
    for (let i = 0; i < 3; i++) await r.pass("p", "9.9.2");
    expect(r.runner.calls.map((c) => c[2])).toEqual([OLD]);
  });
});

describe("the pause", () => {
  async function twice() {
    const r = await start(1);
    r.release("MOX-2", "Release 9.9.2", "/r/devd", 200);
    await install(r, "9.9.2", 100, 90);
    await r.pass("p", "9.9.2");
    await r.pass("p", OLD);
    // The rollback sync that this pass launched ends well on every machine.
    const id = r.store.eventsOfKind("tick.sync-attempt").at(-1)?.data.attempt;
    r.end(
      typeof id === "string" ? id : null,
      [
        ["hq", `ok ${OLD}`],
        ["w1", `ok ${OLD}`],
      ],
      OLD,
    );
    r.clock.advance(600_000);
    runs(r, 100, 0);
    r.release("MOX-3", "Release 9.9.3", "/r/devd", 300);
    await r.pass("p", OLD);
    expect(r.runner.calls.at(-1)?.[2]).toBe("9.9.3");
    await install(r, "9.9.3", 100, 90);
    await r.pass("p", "9.9.3");
    return r;
  }

  test("a second reject in a row pauses: one blocker, no sync for a new release", async () => {
    const r = await twice();
    expect(gates(r).map((g) => g.verdict)).toEqual(["reject", "reject", "paused"]);
    r.runner.calls.length = 0;
    await r.pass("p", "9.9.3");
    expect(r.runner.calls.map((c) => c[2])).toEqual([OLD]);
    r.release("MOX-4", "Release 9.9.4", "/r/devd", 400);
    r.runner.calls.length = 0;
    for (let i = 0; i < 20; i++) await r.pass("p", OLD);
    expect(r.runner.calls).toEqual([]);
    const paused = r.ev("tick.flag").filter((f) => String(f.key).startsWith("release-gate:paused"));
    expect(paused.length).toBe(1);
  });

  test("a hand sync that is accepted ends the pause, and a later reject pins again", async () => {
    const r = await twice();
    for (let i = 0; i < 3; i++) await r.pass("p", OLD);
    // A person syncs 9.9.5 by hand; its window is quiet.
    await install(r, "9.9.5", 100, 0);
    await r.pass("p", "9.9.5");
    expect(gates(r).at(-1)?.verdict).toBe("accept");
    r.release("MOX-5", "Release 9.9.5", "/r/devd", 500);
    r.release("MOX-6", "Release 9.9.6", "/r/devd", 600);
    r.runner.calls.length = 0;
    await r.pass("p", "9.9.5");
    expect(r.runner.calls.at(-1)?.[2]).toBe("9.9.6");
    await install(r, "9.9.6", 100, 90);
    await r.pass("p", "9.9.6");
    expect(gates(r).at(-1)?.verdict).toBe("reject");
    r.runner.calls.length = 0;
    await r.pass("p", "9.9.6");
    expect(r.runner.calls.map((c) => c[2])).toEqual(["9.9.5"]);
  });
});

describe("the pin-back target and its coverage", () => {
  async function rejectedSpan() {
    const r = await start(1);
    r.release("MOX-2", "Release 9.9.2", "/r/devd", 200);
    await install(r, "9.9.2", 100, 90);
    await r.pass("p", "9.9.2");
    expect(gates(r).map((g) => g.verdict)).toEqual(["reject"]);
    return r;
  }

  test("a newer card without an install record does not replace the accepted target", async () => {
    const r = await rejectedSpan();
    r.release("MOX-4", "Release 9.9.4", "/r/devd", 400);
    r.runner.calls.length = 0;
    await r.pass("p", "9.9.2");
    expect(r.runner.calls.map((c) => c[2])).toEqual([OLD]);
  });

  test("a worker that failed the rollback is retried despite an older success", async () => {
    const r = await rejectedSpan();
    r.runner.calls.length = 0;
    await r.pass("p", "9.9.2");
    const id = r.runner.calls.at(-1)?.[4] ?? null;
    r.end(
      id,
      [
        ["hq", `installed 9.9.2 -> ${OLD}`],
        ["w1", "failed: offline"],
      ],
      OLD,
    );
    r.clock.advance(600_000);
    r.runner.calls.length = 0;
    await r.pass("p", OLD);
    expect(r.runner.calls.map((c) => c[2])).toEqual([OLD]);
  });

  test("a verdict waits for 100 passes before the install", async () => {
    const r = rig();
    r.release("MOX-1", `Release ${OLD}`, "/r/devd", 100);
    await r.pass("p", OLD);
    runs(r, 4, 0);
    await install(r, "9.9.2", 100, 90);
    await r.pass("p", "9.9.2");
    expect(gates(r)).toEqual([]);
  });
});
