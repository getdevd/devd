/** A tick step that fails again and again is held alone; no other step and no delivery stops. */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { heldStep, recordError, type TickCtx } from "../../../src/tick/pass.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { roomyWorker } from "../../helpers/roomy-worker.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const EMPTY: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };
const EM_SID = "00000000-0000-4000-8000-0000000000e1";

type Hold = { state: string } | null;

/** The store methods of the hold, called by name: on code without them the test fails by assertion. */
const holdOf = (store: Store, step: string, scope: string): Hold => {
  const read = Reflect.get(store, "tickStepHold");
  return typeof read === "function" ? read.call(store, step, scope) : null;
};
const runOf = (store: Store, step: string, scope: string, failed: string | null): unknown => {
  const record = Reflect.get(store, "recordTickStepRun");
  return typeof record === "function" ? record.call(store, step, scope, failed, 3) : "no method";
};

class Pane extends StubRunner {
  override async activity() {
    return ok({ quiet_s: 60, tool_running: false });
  }
}

function world(failStep = "audit") {
  const dir = tempDir();
  const clock = new FakeClock(NOW);
  const dbFile = join(dir, "devd.db");
  const opened = Store.open(dbFile, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const config: Config = {
    claude_model: "claude-opus-5-5",
    machines: {
      hq: { slots: 4 },
      w1: {
        slots: 1,
        ssh: { host: "w1.net", user: "dev", key: "/keys/id" },
        repos: { p: ["/w1/p"] },
      },
    },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r/p", connection: "c" } },
    tick: { auto_spawn: true },
  };
  // One Todo card with a passed spec review: the card start step spawns it in the first pass.
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  passTodoCards(fake, (body) => body(store));
  fake.put("A-1", "Todo");
  const starts: string[] = [];
  const seen: { ctx: TickCtx | null } = { ctx: null };
  const log = join(dir, "fail.log");
  writeFileSync(log, "");
  const typed: string[] = [];
  let scans = 0;
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new Pane(),
    refreshCard: async () => null,
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    waitsDir: join(dir, "waits"),
    typeInto: async (_row, text) => {
      typed.push(text);
      return null;
    },
  };
  insertOpen(store, {
    session_id: EM_SID,
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: dir,
    status: "running",
    started_at: NOW - 1000,
  });
  store.setIdleSince(EM_SID, NOW - 500);
  const sessions: { name: string; role: "em" | "tl"; project: string | null; id: string }[] = [
    { name: "ops", role: "em", project: null, id: "00000000-0000-4000-8000-0000000000e2" },
    { name: "tl:p", role: "tl", project: "p", id: "00000000-0000-4000-8000-0000000000e3" },
  ];
  for (const { name, role, project, id } of sessions) {
    insertOpen(store, {
      session_id: id,
      name,
      role,
      card_id: null,
      project,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: dir,
      status: "running",
      started_at: NOW - 1000,
    });
    store.setIdleSince(id, NOW - 500);
  }
  addLiveTl(store, ["p"], NOW, life.runner instanceof StubRunner ? life.runner : undefined);
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: {
      HOME: dir,
      DEVD_TEST_KEY: "k",
      K: "key",
      DEVD_TEST_FAIL_STEP: failStep,
      DEVD_TEST_FAIL_LOG: log,
    },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({ c: fake }).factory,
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    tick: {
      ctx: (c) => {
        seen.ctx = c;
      },
      seams: {
        scan: async () => {
          scans++;
          return EMPTY;
        },
        raiseCap: async () => EMPTY,
        spawn: async (argv) => {
          starts.push(String(argv[3]));
          fake.put("A-1", "In Progress");
          return EMPTY;
        },
        worker: {
          ...roomyWorker,
          live: roomyWorker.live,
        },
        tell: async () => EMPTY,
      },
    },
  };
  return {
    store,
    clock,
    dir,
    dbFile,
    typed,
    scans: () => scans,
    starts,
    ctx: () => seen.ctx,
    pass: () => tickPass(deps, config, life, main),
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean).length,
    of: (k: string) => store.eventsOfKind(k),
    told: () => store.messagesOf(["em"]).filter((m) => m.text.includes("holds the step")),
  };
}

describe("a step that fails in a row", () => {
  test("is held after 3 passes; the other steps run in every pass", async () => {
    const w = world();
    for (let i = 0; i < 10; i++) {
      await w.pass();
      w.clock.advance(MIN);
    }
    expect(w.calls()).toBe(3);
    const rows = holdOf(w.store, "audit", "");
    expect(rows?.state).toBe("held");
    expect(w.of("tick.step-held")).toHaveLength(1);
    expect(w.of("tick.step-held")[0]?.data.step).toBe("audit");
    expect(w.told()).toHaveLength(1);
    // The two other steps ran in all 10 passes, and the card start step started the Todo card.
    expect(w.scans()).toBe(10);
    expect(w.of("tick.run").filter((e) => e.data.project === "p")).toHaveLength(10);
    expect(w.starts).toEqual(["A-1"]);
    expect(w.of("tick.paused")).toHaveLength(0);
  });

  test("a failing step of a project is held for that project only", async () => {
    const w = world("diskUse:p");
    for (let i = 0; i < 5; i++) {
      await w.pass();
      w.clock.advance(MIN);
    }
    expect(w.calls()).toBe(3);
    expect(holdOf(w.store, "diskUse", "p")?.state).toBe("held");
    expect(holdOf(w.store, "audit", "")).toBeNull();
    // The other steps of the project and the scan of its rows run in every pass.
    expect(w.scans()).toBe(5);
    expect(w.told()[0]?.to_addr).toBe("em");
  });

  test("held steps never stop the delivery to ops and to a TL session", async () => {
    const w = world();
    for (let i = 0; i < 4; i++) {
      await w.pass();
      w.clock.advance(MIN);
    }
    expect(holdOf(w.store, "audit", "")?.state).toBe("held");
    // The read notices of the hold are acked, so a new pointer is typed for each new message.
    w.store.ackMessages(
      w.store.pendingMessages(["em"]).map((m) => m.id),
      ["em"],
    );
    w.typed.length = 0;
    const toOps = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "ops",
      text: "hello ops",
    });
    const toTl = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "eng:A-1",
      to: "tl:p",
      text: "hello tl",
    });
    await w.pass();
    const named = (id: number) => w.typed.filter((t) => t.includes(String(id)));
    expect(named(toOps)).toHaveLength(1);
    expect(named(toTl)).toHaveLength(1);
  });

  test("a held step runs once per retry time, and a fail adds no event and no message", async () => {
    const w = world();
    for (let i = 0; i < 3; i++) {
      await w.pass();
      w.clock.advance(MIN);
    }
    // The hold was set at minute 2; the retry time is minute 12.
    expect(w.calls()).toBe(3);
    w.clock.advance(7 * MIN);
    await w.pass();
    expect(w.calls()).toBe(3);
    w.clock.advance(2 * MIN);
    await w.pass();
    expect(w.calls()).toBe(4);
    expect(w.of("tick.step-held")).toHaveLength(1);
    expect(w.told()).toHaveLength(1);
    // The failed run at minute 12 moved the next retry to minute 22.
    w.clock.advance(9 * MIN);
    await w.pass();
    expect(w.calls()).toBe(4);
    w.clock.advance(2 * MIN);
    await w.pass();
    expect(w.calls()).toBe(5);
  });

  test("a hold survives a new store handle, and a run that finishes releases it", async () => {
    const w = world();
    for (let i = 0; i < 3; i++) {
      await w.pass();
      w.clock.advance(MIN);
    }
    const again = Store.open(w.dbFile, w.clock);
    if (!again.ok) throw new Error("store");
    expect(holdOf(again.value, "audit", "")?.state).toBe("held");
    const before = again.value.eventsOfKind("tick.step-held").length;
    expect(runOf(again.value, "audit", "", null)).toBe("released");
    expect(holdOf(again.value, "audit", "")?.state).toBe("released");
    expect(again.value.eventsOfKind("tick.step-released")).toHaveLength(1);
    expect(again.value.eventsOfKind("tick.step-held")).toHaveLength(before);
    again.value.close();
  });

  test("the errors of a nested held step never hold the step around it", async () => {
    const w = world("none");
    await w.pass();
    const ctx = w.ctx();
    if (ctx === null) throw new Error("no ctx");
    for (let i = 0; i < 4; i++)
      await heldStep(ctx, "outer", "p", async () => {
        await heldStep(
          ctx,
          "inner",
          "p",
          () => {
            throw new Error("inner boom");
          },
          (e) => recordError(ctx, "p", null, "row", e),
        );
      });
    expect(holdOf(w.store, "inner", "p")?.state).toBe("held");
    expect(holdOf(w.store, "outer", "p")?.state ?? "none").not.toBe("held");
  });

  test("a step that fails twice and then finishes is never held", () => {
    const w = world();
    expect(runOf(w.store, "audit", "", "boom")).toBeNull();
    expect(runOf(w.store, "audit", "", "boom")).toBeNull();
    expect(runOf(w.store, "audit", "", null)).toBeNull();
    expect(runOf(w.store, "audit", "", "boom")).toBeNull();
    expect(runOf(w.store, "audit", "", "boom")).toBeNull();
    expect(holdOf(w.store, "audit", "")?.state).toBe("open");
    expect(w.of("tick.step-held")).toHaveLength(0);
    expect(w.told()).toHaveLength(0);
  });
});

describe("the step keys of `devd config set`", () => {
  const set = async (key: string, value: string) => {
    const clock = new FakeClock(NOW);
    const home = homeWith({ projects: {} });
    const env = { DEVD_ROLE: "em", DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: EM_SID };
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    insertOpen(opened.value, {
      session_id: EM_SID,
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    opened.value.close();
    const r = await run(["config", "set", key, value], { home, clock, env });
    const text = (() => {
      try {
        return readFileSync(join(home, ".devd", "config.json"), "utf8");
      } catch {
        return "";
      }
    })();
    return { r, text };
  };

  for (const key of ["tick.step_error_limit", "tick.step_retry_minutes"])
    test(`${key} takes a positive integer only`, async () => {
      for (const bad of ["0"]) {
        const { r } = await set(key, bad);
        expect(r.code).not.toBe(0);
        expect(r.err).toContain(key);
      }
      const good = await set(key, "5");
      expect([good.r.code, good.r.err]).toEqual([0, ""]);
      expect(good.text).toContain("5");
    });

  test("the old key tick.error_limit is unknown", async () => {
    const { r } = await set("tick.error_limit", "50");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("tick.error_limit");
  });
});
