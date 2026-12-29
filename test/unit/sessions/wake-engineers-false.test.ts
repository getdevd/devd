/** No automatic resume starts a machine whose `engineers` key is false. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, ProviderConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const provider: ProviderConfig = {
  kind: "gce",
  project: "x",
  zone: "z",
  instance: "i",
  account: "a",
};
const SID = "00000000-0000-4000-8000-0000000000a1";
const T0 = 1_000_000_000;

function rig(engineers: boolean) {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
  runner.status_.set(SID, "stopped");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 1, engineers: false },
    w1: { slots: 1, ssh, provider, engineers, repos: { p1: ["/r/w1"] } },
  };
  const ensured: string[] = [];
  store.setMachinePower({
    machine: "w1",
    state: "stopped",
    changed_at: 1,
    idle_polls: 0,
  });
  store.insertSession({
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "w1",
    runtime: "claude",
    handle: "h",
    cwd: "/r/w1/.devd/worktrees/A-1",
    status: "running",
    started_at: 1_000,
  });
  store.recordSessionExit(SID, null);
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s",
    state_name: "In Progress",
    url: "u",
    refreshed_at: T0,
  });
  store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p1",
    to: "eng:A-1",
    text: "go on with the parser",
  });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    maxEngineers: 4,
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    ensure: async (alias) => {
      ensured.push(alias);
      return ok(undefined);
    },
  };
  return { store, ensured, deps };
}

const skips = (store: Store) => store.eventsOfKind("machine.start-skipped").map((e) => e.data);

describe("engineers=false", () => {
  test("three passes start nothing and write one skip event each", async () => {
    const t = rig(false);
    for (let i = 1; i <= 3; i++) {
      await recoverSessionsLocked(t.deps);
      expect(t.ensured).toEqual([]);
      expect(skips(t.store)).toHaveLength(i);
    }
    expect(skips(t.store)[0]).toEqual({ machine: "w1", session: SID, reason: "engineers=false" });
  });

  test("engineers=true starts the machine once", async () => {
    const t = rig(true);
    await recoverSessionsLocked(t.deps);
    expect(t.ensured).toEqual(["w1"]);
    expect(skips(t.store)).toEqual([]);
  });
});
