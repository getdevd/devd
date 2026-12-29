import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { type MachinePowerRow, Store } from "../../../src/core/store.ts";
import type { EnsureDeps } from "../../../src/machines/ensure.ts";
import type { ProviderError } from "../../../src/machines/types.ts";
import { scriptedProvider } from "../../helpers/fake-provider.ts";
import { type Answer, ran, sequencedTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** Loads the module inside the test, so a base without it fails by assertion. */
async function ensureRunning(d: EnsureDeps) {
  const mod = await import("../../../src/machines/ensure.ts").catch(() => null);
  expect(mod).not.toBeNull();
  if (mod === null) throw new Error("unreachable");
  return mod.ensureRunning(d);
}

type Statuses = Parameters<typeof scriptedProvider>[0]["statuses"];
const failed: ProviderError = { kind: "failed", exitCode: 1, detail: "quota" };

function setup(opts: {
  statuses: Parameters<typeof scriptedProvider>[0]["statuses"];
  answers?: Answer[];
  tookMs?: number;
  startResult?: Parameters<typeof scriptedProvider>[0]["startResult"];
  onStart?: (clock: FakeClock, set: (s: Statuses) => void) => void;
}) {
  const clock = new FakeClock(0);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("open");
  const store = opened.value;
  const provider = scriptedProvider({
    statuses: opts.statuses,
    ...(opts.startResult ? { startResult: opts.startResult } : {}),
    onStart: (set) => opts.onStart?.(clock, set),
  });
  const transport = sequencedTransport(opts.answers ?? [ran(0)], clock, opts.tookMs ?? 0);
  const run = () => ensureRunning({ alias: "m1", provider, transport, store, clock });
  return { clock, store, provider, transport, run };
}
const starts = (p: { calls: string[] }) => p.calls.filter((c) => c === "start").length;
const statusCalls = (p: { calls: string[] }) => p.calls.filter((c) => c === "status").length;

describe("ensureRunning", () => {
  test("starts a stopped machine and waits for five probes", async () => {
    const s = setup({
      statuses: ["stopped"],
      answers: [ran(1), ran(1), ran(1), ran(1), ran(0)],
      onStart: (_c, set) => set(["running"]),
    });
    expect((await s.run()).ok).toBe(true);
    expect(starts(s.provider)).toBe(1);
    expect(s.store.getMachinePower("m1")).toEqual({
      machine: "m1",
      state: "running",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
    });
    expect(s.transport.calls).toHaveLength(5);
    for (const c of s.transport.calls) {
      expect(c.machine).toBe("m1");
      expect(c.argv).toEqual(["true"]);
      expect(c.opts.timeoutMs).toBe(10000);
    }
    expect(s.clock.now()).toBe(20000);
  });

  test("a running machine keeps a running record and writes the others", async () => {
    const kept: MachinePowerRow = {
      machine: "m1",
      state: "running",
      changed_at: 7,
      idle_polls: 3,
      idle_since: null,
    };
    const a = setup({ statuses: ["running"] });
    a.store.setMachinePower(kept);
    expect((await a.run()).ok).toBe(true);
    expect(a.store.getMachinePower("m1")).toEqual(kept);
    expect(starts(a.provider)).toBe(0);
    expect(a.transport.calls).toHaveLength(1);
    const fresh: MachinePowerRow = {
      machine: "m1",
      state: "running",
      changed_at: 0,
      idle_polls: 0,
      idle_since: null,
    };
    const b = setup({ statuses: ["running"] });
    await b.run();
    expect(b.store.getMachinePower("m1")).toEqual(fresh);
  });

  test("a start renews a record that already said running", async () => {
    const old: MachinePowerRow = {
      machine: "m1",
      state: "running",
      changed_at: 1000,
      idle_polls: 20,
      idle_since: null,
    };
    const s = setup({ statuses: ["stopped"], onStart: (_c, set) => set(["running"]) });
    s.store.setMachinePower(old);
    s.clock.advance(5000);
    expect((await s.run()).ok).toBe(true);
    expect(starts(s.provider)).toBe(1);
    expect(s.store.getMachinePower("m1")).toEqual({
      machine: "m1",
      state: "running",
      changed_at: s.clock.now(),
      idle_polls: 0,
      idle_since: null,
    });
    expect(s.clock.now()).toBeGreaterThan(1000);
  });

  test("a stopping record belongs to its stopper: it is not rewritten and the call fails", async () => {
    const stopping: MachinePowerRow = {
      machine: "m1",
      state: "stopping",
      changed_at: 5,
      idle_polls: 2,
      idle_since: null,
    };
    const s = setup({ statuses: ["running"] });
    s.store.setMachinePower(stopping);
    const res = await s.run();
    expect(res).toEqual(err("machine m1 is being stopped"));
    expect(s.store.getMachinePower("m1")).toEqual(stopping);
    expect(starts(s.provider)).toBe(0);
    expect(s.transport.calls).toHaveLength(0);
  });

  test("a stopped machine with a stopping record is not started and keeps the record", async () => {
    const stopping: MachinePowerRow = {
      machine: "m1",
      state: "stopping",
      changed_at: 5,
      idle_polls: 2,
      idle_since: null,
    };
    const s = setup({ statuses: ["stopped"] });
    s.store.setMachinePower(stopping);
    expect(await s.run()).toEqual(err("machine m1 is being stopped"));
    expect(starts(s.provider)).toBe(0);
    expect(s.store.getMachinePower("m1")).toEqual(stopping);
  });

  test("a stop that begins during the start keeps its record", async () => {
    const stopping: MachinePowerRow = {
      machine: "m1",
      state: "stopping",
      changed_at: 5,
      idle_polls: 2,
      idle_since: null,
    };
    let mark: () => void = () => {};
    const s = setup({ statuses: ["stopped"], onStart: () => mark() });
    mark = () => s.store.setMachinePower(stopping);
    expect(await s.run()).toEqual(err("machine m1 is being stopped"));
    expect(s.store.getMachinePower("m1")).toEqual(stopping);
  });

  test("a machine that never answers gives the 180 s error", async () => {
    const s = setup({ statuses: ["running"], answers: [ran(1)] });
    const res = await s.run();
    expect(res).toEqual(
      err("machine m1 did not answer within 180 s; check key expiry for it in devd doctor"),
    );
    expect(s.clock.now()).toBe(180000);
    expect(s.transport.calls).toHaveLength(36);
    const t = s.transport.calls.map((c) => c.opts.timeoutMs);
    expect(t.slice(0, 35).every((x) => x === 10000)).toBe(true);
    expect(t[35]).toBe(5000);
    expect(s.store.getMachinePower("m1")?.state).toBe("running");
  });

  test("a throwing or failing probe counts as not yet", async () => {
    const bads: Answer[] = ["throw", err({ kind: "unreachable", detail: "x" })];
    for (const bad of bads) {
      const s = setup({ statuses: ["running"], answers: [bad, bad, ran(0)] });
      expect((await s.run()).ok).toBe(true);
      expect(s.clock.now()).toBe(10000);
    }
  });

  test("a failed start leaves the record and probes nothing", async () => {
    const a = setup({ statuses: ["stopped"], startResult: err(failed) });
    a.store.setMachinePower({ machine: "m1", state: "stopped", changed_at: 1, idle_polls: 0 });
    const res = await a.run();
    expect(!res.ok && res.error).toContain("could not start");
    expect(!res.ok && res.error).toContain("quota");
    expect(a.store.getMachinePower("m1")?.state).toBe("stopped");
    expect(a.transport.calls).toHaveLength(0);
    const b = setup({ statuses: ["stopped"], startResult: err(failed) });
    await b.run();
    expect(b.store.getMachinePower("m1")).toBeNull();
  });

  test("waits out a changing state", async () => {
    let at = -1;
    const s = setup({
      statuses: ["changing", "changing", "stopped"],
      onStart: (c, set) => {
        at = c.now();
        set(["running"]);
      },
    });
    expect((await s.run()).ok).toBe(true);
    expect(at).toBe(10000);
    expect(starts(s.provider)).toBe(1);
    expect(statusCalls(s.provider)).toBe(3);
  });

  test("gives up on a machine that stays changing", async () => {
    const s = setup({ statuses: ["changing"] });
    const res = await s.run();
    expect(res).toEqual(err("machine m1 is still changing state after 120 s"));
    expect(s.clock.now()).toBe(120000);
    expect(statusCalls(s.provider)).toBe(25);
    expect(starts(s.provider)).toBe(0);
    expect(s.transport.calls).toHaveLength(0);
    expect(s.store.getMachinePower("m1")).toBeNull();
  });

  test("slow probes use the remaining time for the last sleep", async () => {
    const s = setup({ statuses: ["running"], answers: [ran(1)], tookMs: 9000 });
    const res = await s.run();
    expect(!res.ok && res.error).toContain("did not answer within 180 s");
    expect(s.transport.calls).toHaveLength(13);
    expect(s.transport.calls.every((c) => c.opts.timeoutMs === 10000)).toBe(true);
    expect(s.clock.now()).toBe(180000);
  });

  test("a status error stops before any start or probe", async () => {
    const s = setup({ statuses: [failed] });
    const res = await s.run();
    expect(res).toEqual(err("machine m1: the cloud command failed (exit 1): quota"));
    expect(starts(s.provider)).toBe(0);
    expect(s.transport.calls).toHaveLength(0);
    expect(s.store.getMachinePower("m1")).toBeNull();
  });
});
