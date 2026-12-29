import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import type { FoldDef } from "../../../src/core/fold-state.parser.ts";
import { unsetKeysFold } from "../../../src/core/folds/unset-keys.ts";
import { Store } from "../../../src/core/store.ts";
import { connectionOf } from "../../../src/tick/finish.ts";
import { newTally, type TickCtx, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [{ id: "s-todo", name: "Todo" }];
const conn = (key: string): Connection => ({
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: key,
  states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Todo" },
});
const CONFIG: Config = {
  connections: { acmeco: conn("ACMECO_KEY") },
  projects: { a: { repo: "/a", connection: "acmeco" }, b: { repo: "/b", connection: "acmeco" } },
};

function rig() {
  const clock = new FakeClock(1_800_000_000_000);
  const dir = tempDir();
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const scans: string[] = [];
  const real = store.fold.bind(store);
  store.fold = <S>(def: FoldDef<S>): S => {
    scans.push(def.name);
    return real(def);
  };
  const env: Record<string, string | undefined> = {};
  const { factory } = fakeFactory({ acmeco: new FakeTracker(STATES) });
  const never = async (): Promise<never> => {
    throw new Error("no such call");
  };
  const ctx: TickCtx = {
    config: CONFIG,
    env,
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: {
      scan: async () => ({ exitCode: 0, stdout: '{"rows":[]}', stderr: "" }),
      raiseCap: never,
      spawn: never,
      worker: { live: never, stopUnit: never },
    },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    escalation: { to: [], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const calls = (n: number) => async (project: string, c: TickCtx) => {
    for (let i = 0; i < n; i++) connectionOf(c, project);
    return [];
  };
  const keyScans = () => scans.filter((name) => name === unsetKeysFold.name).length;
  return { ctx, env, keyScans, calls, errors: () => store.eventsOfKind("tick.error") };
}

describe("the unset-key scan in one pass", () => {
  test("five connectionOf calls scan the key records once", async () => {
    const r = rig();
    await tickProject("a", r.ctx, r.calls(5));
    expect(r.keyScans()).toBe(1);
  });

  test("the connection is reported once in the pass", async () => {
    const r = rig();
    await tickProject("a", r.ctx, r.calls(2));
    expect(r.errors()).toHaveLength(1);
  });

  test("a call outside a pass scans on each call and reports once", () => {
    const r = rig();
    connectionOf(r.ctx, "a");
    expect(r.keyScans()).toBe(1);
    connectionOf(r.ctx, "a");
    expect(r.errors()).toHaveLength(1);
    expect(r.keyScans()).toBe(2);
  });

  test("the set does not outlive its pass", async () => {
    const r = rig();
    await tickProject("a", r.ctx, r.calls(1));
    expect(r.ctx.unsetOpen).toBeUndefined();
    await tickProject("a", r.ctx, async () => {
      throw new Error("rule failed");
    });
    expect(r.ctx.unsetOpen).toBeUndefined();
  });

  test("a key cleared in one pass and unset again is reported once more", async () => {
    const r = rig();
    await tickProject("a", r.ctx, r.calls(2));
    r.env.ACMECO_KEY = "k";
    await tickProject("a", r.ctx, r.calls(1));
    delete r.env.ACMECO_KEY;
    await tickProject("a", r.ctx, r.calls(3));
    expect(r.errors()).toHaveLength(2);
  });

  test("a name cleared at pass start and unset again in that pass is reported once", async () => {
    const r = rig();
    await tickProject("a", r.ctx, r.calls(1));
    r.env.ACMECO_KEY = "k";
    await tickProject("a", r.ctx, async (project, c) => {
      expect(c.unsetOpen?.has("acmeco")).toBe(false);
      delete r.env.ACMECO_KEY;
      connectionOf(c, project);
      connectionOf(c, project);
      return [];
    });
    expect(r.errors()).toHaveLength(2);
  });

  test("a second project on the same connection stays hidden, as with a fresh scan", async () => {
    const r = rig();
    await tickProject("a", r.ctx, r.calls(1));
    await tickProject("b", r.ctx, r.calls(2));
    expect(r.errors().map((e) => e.data.project)).toEqual(["a"]);
  });

  test("a second project is reported in a new clear cycle", async () => {
    const r = rig();
    await tickProject("a", r.ctx, r.calls(1));
    r.env.ACMECO_KEY = "k";
    await tickProject("a", r.ctx, r.calls(1));
    delete r.env.ACMECO_KEY;
    await tickProject("b", r.ctx, r.calls(2));
    expect(r.errors().map((e) => e.data.project)).toEqual(["a", "b"]);
  });
});
