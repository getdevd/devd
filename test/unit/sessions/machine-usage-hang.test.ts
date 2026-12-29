import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import * as lifecycle from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_000_000_000;
const SEC = 1000;
const never = () => new Promise<never>(() => {});

/** A runner on a remote machine: the status read answers or hangs, the usage read hangs. */
function machineRunner(statusHangs: boolean): SessionRunner {
  const runner = new StubRunner();
  runner.status_.set("tl-session", "running");
  runner.status = statusHangs ? never : async () => ok("running");
  runner.usage = never;
  runner.activity = async () => ok({ quiet_s: 0, tool_running: false });
  return runner;
}

function setup(statusHangs: boolean, machine = "m1") {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "tl-session",
    name: "tl:p1",
    role: "tl",
    card_id: null,
    project: "p1",
    machine,
    runtime: "fake",
    handle: "tl-session",
    cwd: tempDir(),
    status: "running",
    started_at: NOW - 1000 * SEC,
  });
  store.setIdleSince("tl-session", NOW);
  const message = store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "tl:p1",
    text: "hi",
  });
  const typed: string[] = [];
  const runner = machineRunner(statusHangs);
  const deps: lifecycle.LifecycleDeps = {
    store,
    runner: machine === "hq" ? runner : new StubRunner(),
    runnerFor: () => runner,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: join(tempDir(), "waits"),
    typeInto: async (_row, text) => {
      typed.push(text);
      return null;
    },
  };
  return { clock, store, deps, typed, message };
}

/** Runs the refresh, moving the fake clock in 1 s steps until it answers. */
async function refresh(t: ReturnType<typeof setup>) {
  let result: Awaited<ReturnType<typeof lifecycle.refreshSessions>> | undefined;
  const run = lifecycle.refreshSessions(t.deps).then((r) => {
    result = r;
  });
  for (let i = 0; i < 30 && result === undefined; i++) {
    await new Promise<void>((r) => setImmediate(r));
    t.clock.advance(1 * SEC);
  }
  // A refresh that never answers fails here, not by a hang.
  expect(result).toBeDefined();
  await run;
  if (result === undefined || !result.ok) throw new Error("the refresh did not answer");
  return result.value;
}

describe("a usage read that hangs does not make the machine unreachable", () => {
  test("status answers, usage hangs: the machine is reachable, its rows are checked and delivery runs", async () => {
    const t = setup(false);
    const r = await refresh(t);
    expect(r.unreachable).toEqual([]);
    expect(r.unchecked).toEqual([]);
    expect(r.warnings.join("\n")).toContain("usage not read");
    const warnings = await lifecycle.recoverSessionsLocked(
      t.deps,
      {},
      null,
      () => true,
      new Set(r.unchecked),
      true,
    );
    expect(warnings).toEqual([]);
    expect(t.typed).toEqual([`devd: new message ${t.message} from owner; run devd inbox`]);
    expect(
      t.store.eventsOfKind(lifecycle.POINTER_PUSHED).some((e) => e.data.message === t.message),
    ).toBe(true);
  });

  test("status hangs: the machine is still listed unreachable and its row is unchecked", async () => {
    const t = setup(true);
    const r = await refresh(t);
    expect(r.unreachable).toEqual(["m1"]);
    expect(r.unchecked).toEqual(["tl-session"]);
  });

  test("a usage read that hangs on HQ is cut off too and the row stays checked", async () => {
    const t = setup(false, "hq");
    const r = await refresh(t);
    expect(r.unreachable).toEqual([]);
    expect(r.unchecked).toEqual([]);
    expect(r.warnings.join("\n")).toContain("usage not read");
  });

  test("a usage read that answers after the deadline writes nothing", async () => {
    const t = setup(false);
    let answer: () => void = () => {};
    const runner = machineRunner(false);
    runner.usage = () =>
      new Promise((resolve) => {
        answer = () =>
          resolve(
            ok({
              input_tokens: 1,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
              output_tokens: 1,
            }),
          );
      });
    const deps = { ...t.deps, runnerFor: () => runner };
    const recorded: string[] = [];
    const store = new Proxy(t.store, {
      get: (target, prop) => {
        if (prop === "recordSessionUsage") return () => recorded.push("usage");
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const r = await refresh({ ...t, deps: { ...deps, store } });
    expect(r.unreachable).toEqual([]);
    answer();
    await new Promise<void>((x) => setImmediate(x));
    expect(recorded).toEqual([]);
  });
});
