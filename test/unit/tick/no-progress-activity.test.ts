import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { isParked } from "../../../src/tick/park.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000002";
const T0 = 1_000_000;
const MIN = 60_000;

class PaneRunner extends StubRunner {
  text: string | null = "idle";
  override async pane(): Promise<Result<string, SessionError>> {
    return this.text === null ? err({ kind: "pane-failed", detail: "gone" }) : ok(this.text);
  }
}

async function setup() {
  const dir = tempDir("devd-no-progress-activity-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new PaneRunner();
  store.insertSession({
    session_id: ID,
    name: "eng:A-2",
    role: "engineer",
    card_id: "A-2",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: T0,
  });
  runner.status_.set(ID, "running");
  const state = { head: "aaa" };
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    ensure: async () => ok(undefined),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    git: async () => ok({ exitCode: 0, stdout: `${state.head}\n`, stderr: "" }),
  };
  const config = Config.parse({ projects: { p1: { repo: "/r/o/p" } } });
  const ctx = { store, life, config, tally: newTally(), failed: false };
  const pass = async () => {
    const mod = await import("../../../src/tick/watchdog.ts").catch(() => null);
    expect(mod?.stopNoProgress).toBeDefined();
    await mod?.stopNoProgress(ctx, "p1");
  };
  return { store, runner, clock, pass, state };
}

describe("no-progress clock with commits and pane changes", () => {
  test("a new commit at minute 29 keeps the Engineer at minute 31", async () => {
    const t = await setup();
    await t.pass();
    t.clock.advance(29 * MIN);
    t.state.head = "bbb";
    await t.pass();
    t.clock.advance(2 * MIN);
    await t.pass();
    expect(t.runner.stops).toEqual([]);
    t.clock.advance(30 * MIN);
    await t.pass();
    expect(t.runner.stops).toEqual([ID]);
  });

  test("a pane change at minute 29 keeps the Engineer at minute 31", async () => {
    const t = await setup();
    await t.pass();
    t.clock.advance(29 * MIN);
    t.runner.text = "running tests";
    await t.pass();
    t.clock.advance(2 * MIN);
    await t.pass();
    expect(t.runner.stops).toEqual([]);
  });

  test("no event, commit or pane change for 30 minutes stops and parks", async () => {
    const t = await setup();
    for (let i = 0; i < 6; i++) {
      await t.pass();
      t.clock.advance(5 * MIN);
    }
    await t.pass();
    expect(t.runner.stops).toEqual([ID]);
    expect(isParked(t.store, "A-2", "p1")).toBe(true);
  });

  test("an unreadable pane and head are not a change", async () => {
    const t = await setup();
    await t.pass();
    t.runner.text = null;
    t.clock.advance(31 * MIN);
    await t.pass();
    expect(t.runner.stops).toEqual([ID]);
  });
});
