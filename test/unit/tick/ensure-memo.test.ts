import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, ProviderConfig } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { type LifecycleDeps, wakeForRow } from "../../../src/sessions/lifecycle.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const GCE: ProviderConfig = { kind: "gce", project: "p", zone: "z", instance: "w", account: "a" };
const SSH = { host: "vm", user: "dev", key: "/k" };

function rig(ensureMs: number, fail = false) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const counts: Record<string, number> = {};
  const ensure = async (alias: string): Promise<Result<void, string>> => {
    counts[alias] = (counts[alias] ?? 0) + 1;
    await clock.sleep(ensureMs);
    return fail ? err("start failed") : ok(undefined);
  };
  const base: LifecycleDeps = {
    store,
    runner: new FakeSessionRunner(async () => {
      throw new Error("never runs devd");
    }),
    machines: {
      hq: { slots: 4 },
      w1: { slots: 8, ssh: SSH, provider: GCE },
      w2: { slots: 8, ssh: SSH, provider: GCE },
    },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    slots: {
      take: async () => err({ kind: "full", detail: "unused" }),
      releaseNamed: () => {},
      serverPid: async () => null,
    },
    ensure,
  };
  let n = 0;
  const gone = (machine: string) => {
    n += 1;
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    store.insertSession({
      session_id: id,
      name: `s${n}`,
      role: "engineer",
      card_id: `C-${n}`,
      project: "p1",
      machine,
      runtime: "claude",
      handle: "h",
      cwd: "/remote/wt",
      status: "running",
      started_at: clock.now(),
    });
    store.recordSessionExit(id, null);
    const row = store.getSession(id);
    if (row === null) throw new Error("row");
    return row;
  };
  return { clock, base, counts, gone };
}

async function wakeAll(
  calls: TickCalls,
  base: LifecycleDeps,
  rows: ReturnType<typeof rig>["gone"] extends (m: string) => infer R ? R[] : never,
) {
  const deps = calls.life(base);
  const out = [];
  for (const row of rows) out.push(await wakeForRow(row, deps));
  return out;
}

describe("ensure once for each machine in a pass", () => {
  test("four sessions of one machine make one ensure call, two machines one each", async () => {
    const r = rig(0);
    const calls = new TickCalls(r.clock);
    const rows = [r.gone("w1"), r.gone("w1"), r.gone("w1"), r.gone("w1"), r.gone("w2")];
    const out = await wakeAll(calls, r.base, rows);
    expect(out.every((o) => o.ok)).toBe(true);
    expect(r.counts).toEqual({ w1: 1, w2: 1 });
  });

  test("a failed ensure goes to every session, is not retried, and is tried in the next pass", async () => {
    const r = rig(0, true);
    const calls = new TickCalls(r.clock);
    const out = await wakeAll(calls, r.base, [
      r.gone("w1"),
      r.gone("w1"),
      r.gone("w1"),
      r.gone("w1"),
    ]);
    expect(out.map((o) => o.ok)).toEqual([false, false, false, false]);
    expect(r.counts.w1).toBe(1);
    await wakeAll(new TickCalls(r.clock), r.base, [r.gone("w1")]);
    expect(r.counts.w1).toBe(2);
  });

  test("a 2000 ms ensure adds 2000 ms for four sessions, and the repeat is counted", async () => {
    const r = rig(2000);
    const calls = new TickCalls(r.clock);
    const before = r.clock.now();
    await wakeAll(calls, r.base, [r.gone("w1"), r.gone("w1"), r.gone("w1"), r.gone("w1")]);
    expect(r.clock.now() - before).toBe(2000);
    expect(calls.repeatedEnsures()).toEqual([{ alias: "w1", requests: 4 }]);
  });
});

describe("devd tick logs the repeat", () => {
  async function pass(requests: number) {
    const dir = tempDir();
    const clock = new FakeClock(1_800_000_000_000);
    const opened = Store.open(join(dir, "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    const life: LifecycleDeps = {
      store: opened.value,
      clock,
      runner: new StubRunner(),
      refreshCard: async () => null,
      lockDir: join(dir, "locks"),
      rolesDir: join(dir, "roles"),
      waitsDir: join(dir, "waits"),
      typeInto: async () => null,
    };
    const never = (what: string) => () => {
      throw new Error(`never reaches ${what}`);
    };
    const empty = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
    const deps: CliDeps = {
      clock,
      env: { HOME: dir },
      cwd: dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("a session"),
      git: gitRunner,
      codeHost: never("a code host"),
      readStdin: async () => "",
      tick: {
        seams: {
          scan: async () => empty,
          raiseCap: async () => empty,
          spawn: async () => empty,
          worker: {
            live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
            stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
          },
          tell: async () => empty,
        },
      },
    };
    const calls = new TickCalls(clock);
    const wrapped = calls.life({ ...life, ensure: async () => ok(undefined) });
    for (let i = 0; i < requests; i++) await wrapped.ensure?.("w1");
    await tickPass(deps, { projects: {} } satisfies Config, life, main, calls);
    const log = readFileSync(join(dir, ".devd", "devd.log"), "utf8").split("\n");
    return log.filter((l) => l.includes('"ensure_memo"')).map((l) => JSON.parse(l));
  }

  test("four requests write one ensure_memo line", async () => {
    const lines = await pass(4);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ alias: "w1", requests: 4 });
  });

  test("one request or none writes no ensure_memo line", async () => {
    expect(await pass(1)).toEqual([]);
    expect(await pass(0)).toEqual([]);
  });
});
