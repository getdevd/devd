import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { typeIntoRow } from "../../../src/cli/pane-typing.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { depsFor } from "../../helpers/hq-world.ts";
import { boxOf, EMPTY, SPINNER } from "../../helpers/pane-fixtures.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const SEC = 1000;
const nothing = { exitCode: 0, stdout: "", stderr: "" };
const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

/** One project with a scripted pane runner: the tick types through the real pane checks. */
function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd", "waits"), { recursive: true });
  const waitsDir = join(home, ".devd", "waits");
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock, { operatorOn: true });
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const pane = { box: "", busy: false, fail: false };
  const typed: { target: string; text: string }[] = [];
  const runner: SessionRunner = {
    start: unexpected,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    idle: unexpected,
    machineSessions: unexpected,
    outsideWork: unexpected,
    detach: unexpected,
    once: unexpected,
    resume: unexpected,
    stop: unexpected,
    status: async () => ok("running"),
    activity: async () => ok({ quiet_s: 0, tool_running: false }),
    pane: async () => ok(pane.busy ? SPINNER : pane.box === "" ? EMPTY : boxOf(pane.box)),
    sendKeys: async (ref, key) => {
      if (pane.fail) return err({ kind: "pane-failed", detail: "fake failure" });
      if (typeof key === "object") {
        pane.box = key.text;
        typed.push({ target: ref.sessionId, text: key.text });
      } else if (key === "Enter") pane.box = "";
      return ok(undefined);
    },
  };
  const deps = depsFor(
    { home, clock, env: {} },
    () => {},
    () => {},
  );
  const configPath = join(home, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo: "/r/o/p" } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: { hq: { slots: 4 } },
      clock,
      lockDir: join(home, "locks"),
      rolesDir: join(home, "roles"),
      ensure: async () => ({ ok: true, value: undefined }),
      waitsDir,
      typeInto: async (row, text, onSubmitted) => {
        const res = await typeIntoRow(deps, store, runner, row, [], [], text, onSubmitted);
        if (res === null) return null;
        return "refused" in res ? res.refused : `${res.failed.step}: ${res.failed.detail}`;
      },
    },
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ ...nothing, stdout: JSON.stringify({ rows: [] }) }),
      raiseCap: async () => nothing,
      spawn: async () => nothing,
      worker: { live: unexpected, stopUnit: unexpected },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => nothing,
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const row = (id: string, name: string, role: "tl" | "em" | "engineer", idleS: number | null) => {
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: 1,
    });
    if (idleS !== null) store.setIdleSince(id, NOW - idleS * SEC);
  };
  const pass = async () => {
    await tickProject("p", ctx, produceRules);
  };
  return { store, clock, typed, pane, row, pass };
}

describe("parent-wake backstop uses the pane rule", () => {
  const setup = () => {
    const w = world();
    w.row("em1", "em", "em", 120);
    return w;
  };
  test("neither a report nor a due ask gets a pointer typed into the em pane", async () => {
    const w = setup();
    const report = w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "ops",
      to: "em",
      text: "done",
    });
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "ops",
      to: "em",
      message_class: "owner-decision",
      text: "which?",
      urgency: "high",
    });
    await w.pass();
    expect(w.typed).toEqual([]);
    expect(report).not.toBe(ask);
  });

  test("only a report: nothing typed and no wake act", async () => {
    const w = setup();
    w.store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "ops",
      to: "em",
      text: "done",
    });
    await w.pass();
    expect(w.typed).toEqual([]);
    expect(w.store.latestTlWakeAct(`parentwake:p:em:${NOW - 120 * SEC}`)).toBeNull();
  });

  test("a due ask gets no pointer in the em pane", async () => {
    const w = setup();
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "ops",
      to: "em",
      message_class: "owner-decision",
      text: "which?",
      urgency: "high",
    });
    await w.pass();
    expect(w.typed).toEqual([]);
    expect(ask).toBeGreaterThan(0);
  });
});
