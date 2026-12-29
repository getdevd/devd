/** A finished focus list gives the owner one notice; the guard still refuses every outside card. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { escalate } from "../../../src/tick/escalate.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { type FlagWritten, newTally } from "../../../src/tick/pass.ts";
import { focusRefusal, selectConnection } from "../../../src/trackers/cards.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const OK = { exitCode: 0, stdout: "", stderr: "" };

const project = (list: string[]) => ({
  repo: "/r/p",
  connection: "c",
  focus_epic: list,
  max_engineers: 1,
});

function world(list: string[]) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const config: Config = {
    linear: { key_file: keyFile },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: project(list) },
    tick: { auto_spawn: true },
    machines: { hq: { slots: 4 } },
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: tracker });
  const runner: SessionRunner = new StubRunner();
  runner.probeLive = async () => ok(true);
  tracker.put("T-1", "Todo", "outside card", "", {});
  const told: string[][] = [];
  const make = (): SlotCtx => ({
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store,
    life: { clock, runner },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: { spawn: async () => OK },
    tell: async (argv: readonly string[], before?: () => void) => {
      before?.();
      told.push([...argv]);
      return OK;
    },
  });
  /** One pass: the fill (a fresh context each time, as in a tick), then the flag rule and escalation. */
  const pass = async (): Promise<void> => {
    const ctx = make();
    await fillSlots(ctx, "p");
    const flags: FlagWritten[] = [];
    const { focusSpentFlags } = await import("../../../src/tick/focus-spent.ts").catch(() => ({
      focusSpentFlags: undefined,
    }));
    const open = selectConnection(config, "p");
    focusSpentFlags?.(ctx, "p", open.ok ? open.value.focusEpics : undefined, flags);
    await escalate(
      "p",
      {
        store,
        tell: ctx.tell,
        escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
        life: { clock },
        tally: { notices: 0 },
      },
      flags,
      () => {},
    );
    store.appendEvent("tick.run", { project: "p", flag_keys: flags.map((f) => f.key) });
    clock.advance(60_000);
  };
  const passes = async (n: number) => {
    for (let i = 0; i < n; i++) await pass();
  };
  const notices = () => store.eventsOfKind("tick.notice");
  return { tracker, config, pass, passes, notices, store };
}

describe("a finished focus list", () => {
  test("gives one owner notice that names the project and both epics", async () => {
    const w = world(["E-1", "E-2"]);
    await w.passes(10);
    const n = w.notices();
    expect(n).toHaveLength(1);
    expect(n[0]?.data.level).toBe("owner");
    expect(String(n[0]?.data.key)).toContain("p");
    expect(String(n[0]?.data.text)).toContain("E-1");
    expect(String(n[0]?.data.text)).toContain("E-2");
  });

  test("gives none with an open step, one when it closes, one more for a new list", async () => {
    const w = world(["E-1", "E-2"]);
    w.tracker.put("C-1", "In Progress", "child", "", { parent: "E-1" });
    await w.passes(10);
    expect(w.notices()).toHaveLength(0);
    w.tracker.put("C-1", "Done", "child", "", { parent: "E-1" });
    await w.passes(5);
    expect(w.notices()).toHaveLength(1);
    w.config.projects = { p: project(["E-1", "E-3"]) };
    await w.passes(5);
    expect(w.notices()).toHaveLength(2);
    w.tracker.put("C-2", "In Progress", "child", "", { parent: "E-3" });
    await w.passes(2);
    w.tracker.put("C-2", "Done", "child", "", { parent: "E-3" });
    await w.passes(5);
    expect(w.notices()).toHaveLength(3);
  });

  test("gives a new notice when the list returns to an earlier value", async () => {
    const w = world(["E-1", "E-2"]);
    await w.passes(2);
    w.config.projects = { p: project(["E-1", "E-3"]) };
    await w.passes(2);
    w.config.projects = { p: project(["E-1", "E-2"]) };
    await w.passes(2);
    expect(w.notices()).toHaveLength(3);
  });

  test("still refuses a card outside the list", async () => {
    const w = world(["E-1", "E-2"]);
    await w.passes(3);
    const open = selectConnection(w.config, "p");
    expect(open.ok).toBe(true);
    const refusal = focusRefusal(
      { focusEpics: ["E-1", "E-2"] },
      { id: LinearId.parse("T-1"), parent: LinearId.parse("X-9"), milestone: null },
      {},
    );
    expect(refusal).toBe("not in a focus step (E-1, E-2)");
    expect(w.store.eventsOfKind("tick.pick")).toHaveLength(0);
  });
});
