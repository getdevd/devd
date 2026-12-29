/** A row on a VM devd cannot reach is `unreachable`: stored once, noticed once, never a slot. */
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { unreachableSteps } from "../../../src/tick/escalate.ts";
import { type FlagWritten, newTally } from "../../../src/tick/pass.ts";
import { recordedMachinePower, streakFlags } from "../../../src/tick/rules.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function setup(machine = "hq") {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: id(1),
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine,
    runtime: "claude",
    handle: "u1",
    cwd: "/w/1",
    status: "running",
    started_at: 5_000,
  });
  return { clock, store };
}

async function gone() {
  const mod = await import("../../../src/sessions/gone-check.ts").catch(() => null);
  expect(mod?.markGone).toBeDefined();
  if (mod === null) throw new Error("missing");
  return mod;
}

const runnerOf = (answer: "down" | "running") => {
  const runner = new StubRunner();
  runner.status = async () =>
    answer === "down" ? err({ kind: "status-failed", detail: "ssh: no route" }) : ok("running");
  return runner;
};

describe("an unreachable session row", () => {
  test("a failed status read stores the facts on the row, not gone", async () => {
    const { markGone } = await gone();
    const { clock, store } = setup();
    const rows = store.listSessions();
    await markGone(
      rows,
      { runner: runnerOf("down"), clock, logger: new MemoryLogger(clock), store },
      "t",
    );
    const row = store.getSession(id(1));
    expect(row?.status).toBe("unreachable");
    expect(row?.unreachable_error).toContain("no route");
    expect(row?.power_state).not.toBeNull();
    expect(row?.last_activity_at).toBe(5_000);
  });

  test("a later good read returns the row to its state and records it", async () => {
    const { markGone } = await gone();
    const { clock, store } = setup();
    const logger = new MemoryLogger(clock);
    await markGone(store.listSessions(), { runner: runnerOf("down"), clock, logger, store }, "t");
    expect(store.getSession(id(1))?.status).toBe("unreachable");
    await markGone(
      store.listSessions(),
      { runner: runnerOf("running"), clock, logger, store },
      "t",
    );
    const row = store.getSession(id(1));
    expect(row?.status).toBe("running");
    expect(row?.unreachable_error).toBeNull();
    expect(store.eventsOfKind("session.reachable")).toHaveLength(1);
  });

  test("it holds no slot", () => {
    const { store } = setup();
    expect(Reflect.has(store, "markSessionUnreachable")).toBe(true);
    expect(store.runningSessions()).toHaveLength(1);
    store.markSessionUnreachable(id(1), {
      error: "x",
      power_state: "TERMINATED",
      last_activity_at: 1,
      liveness: null,
    });
    expect(store.runningSessions()).toHaveLength(0);
  });

  test("the notice goes out once per episode and carries the facts", async () => {
    const rules = await import("../../../src/tick/rules.ts");
    expect(rules.episodeFlags).toBeDefined();
    const { episodeFlags } = rules;
    expect(Reflect.has(setup().store, "markSessionUnreachable")).toBe(true);
    const { clock, store } = setup();
    const ctx = { store, tally: newTally(), failed: false };
    const facts = {
      error: "ssh: no route",
      power_state: "TERMINATED",
      last_activity_at: 5_000,
      liveness: null,
    };
    const flags: FlagWritten[] = [];
    store.markSessionUnreachable(id(1), facts);
    episodeFlags(ctx, "p1", flags);
    clock.advance(60_000);
    store.markSessionUnreachable(id(1), facts);
    episodeFlags(ctx, "p1", flags);
    expect(flags).toHaveLength(1);
    expect(flags[0]?.text).toContain("ssh: no route");
    expect(flags[0]?.text).toContain("TERMINATED");
    expect(flags[0]?.text).toContain(new Date(5_000).toISOString());
    expect(flags[0]?.text).toContain("unit unknown");
    store.markSessionReachable(id(1));
    clock.advance(60_000);
    store.markSessionUnreachable(id(1), facts);
    episodeFlags(ctx, "p1", flags);
    expect(flags).toHaveLength(2);
  });

  test("the notice starts a subagent unless the cause is known; the EM role text holds no such rule", () => {
    const text = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8");
    expect(text).not.toContain("start a subagent that finds the cause");
    const steps = unreachableSteps("A-1");
    expect(steps).toContain("start a subagent that finds the cause and proposes one action");
    expect(steps).toContain("unless the cause is already known (same VM, same episode)");
  });
});

describe("recorded machine power in unreachable notices", () => {
  const fallbackCases: {
    name: string;
    machine: string | null | undefined;
    power: "stopped" | "running" | "stopping" | null;
    expected: string;
  }[] = [
    { name: "stopped", machine: "vm", power: "stopped", expected: "stopped" },
    { name: "running", machine: "vm", power: "running", expected: "running" },
    { name: "stopping", machine: "vm", power: "stopping", expected: "stopping" },
    { name: "no record", machine: "vm", power: null, expected: "unknown" },
    { name: "null machine", machine: null, power: null, expected: "unknown" },
    { name: "omitted machine", machine: undefined, power: null, expected: "unknown" },
  ];

  test.each(fallbackCases)("three-tick fallback: $name", ({ machine, power, expected }) => {
    const { store, clock } = setup();
    store.setMachinePower({
      machine: "?",
      state: "stopped",
      changed_at: clock.now(),
      idle_polls: 0,
    });
    if (power !== null && machine !== null && machine !== undefined)
      store.setMachinePower({ machine, state: power, changed_at: clock.now(), idle_polls: 0 });
    const readPower = spyOn(store, "getMachinePower");
    const ctx = { store, tally: newTally(), failed: false };
    const flags: FlagWritten[] = [];
    const row = {
      card_id: "A-1",
      ...(machine === undefined ? {} : { machine }),
      attention: "unreachable",
      error: "ssh: no route",
    };
    const unreachable = new Map([["A-1", row]]);
    const first = store.appendEvent("tick.run", { project: "p1", unreachable: ["A-1"] });
    streakFlags(ctx, "p1", unreachable, flags);
    expect(flags).toHaveLength(0);
    store.appendEvent("tick.run", { project: "p1", unreachable: ["A-1"] });
    streakFlags(ctx, "p1", unreachable, flags);
    if (machine == null) expect(readPower).not.toHaveBeenCalled();
    else expect(readPower).toHaveBeenCalledWith(machine);
    expect(flags).toEqual([
      {
        card: "A-1",
        key: `unreachable:${first}`,
        text: `A-1 is unreachable on ${machine ?? "?"} for 3 ticks: ssh: no route; last recorded machine power: ${expected}`,
      },
    ]);
    readPower.mockRestore();
    store.close();
  });

  const states: ("stopped" | "running" | "stopping" | "unknown")[] = [
    "stopped",
    "running",
    "stopping",
    "unknown",
  ];
  test.each(states)("episode uses %s record", async (state) => {
    const { episodeFlags } = await import("../../../src/tick/rules.ts");
    const { store, clock } = setup("vm");
    store.markSessionUnreachable(id(1), {
      error: "ssh: no route",
      power_state: "TERMINATED",
      last_activity_at: 5000,
      liveness: null,
    });
    if (state !== "unknown")
      store.setMachinePower({ machine: "vm", state, changed_at: clock.now(), idle_polls: 0 });
    const flags: FlagWritten[] = [];
    episodeFlags({ store, tally: newTally(), failed: false }, "p1", flags);
    const line = flags[0]?.text ?? "";
    expect(line).toStartWith("A-1 is unreachable on vm: ssh: no route;");
    expect(line).toContain(`power state TERMINATED; last activity ${new Date(5000).toISOString()}`);
    expect(line).toContain(`unit unknown; since ${new Date(clock.now()).toISOString()}`);
    expect(line).toEndWith(`last recorded machine power: ${state}`);
    if (state === "unknown") expect(line).not.toContain("last recorded machine power: stopped");
    store.close();
  });

  test("missing machine never reads the placeholder power record", () => {
    const { store, clock } = setup();
    store.setMachinePower({
      machine: "?",
      state: "stopped",
      changed_at: clock.now(),
      idle_polls: 0,
    });
    let calls = 0;
    const spy = {
      getMachinePower: (machine: string) => {
        calls++;
        return store.getMachinePower(machine);
      },
    };
    expect(recordedMachinePower(spy, null)).toBe("unknown");
    expect(calls).toBe(0);
    expect(recordedMachinePower(spy, "?")).toBe("stopped");
    expect(calls).toBe(1);
    store.close();
  });

  test("the notice holds the complete recovery guidance; the EM prompt does not", () => {
    const path = writeRolePrompt(join(tempDir(), "roles"), "em");
    const prompt = readFileSync(path, "utf8");
    expect(prompt).not.toContain("start a subagent that finds the cause");
    const steps = unreachableSteps("A-1");
    for (const part of [
      "Machine recovery is yours; do not ask the TL to do VM work.",
      "Never delete a VM unless the owner authorizes it.",
      "devd has no standalone safe start command",
      "do not invent a provider command",
      "devd session rehome eng:A-1 --machine <m>",
      "Then run devd resume eng:A-1 when the session can safely resume",
    ])
      expect(steps).toContain(part);
  });
});
