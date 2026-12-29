/** A gone verifier row finds its card's Engineer row on any machine. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const T0 = 1_000_000;

function world(
  engineerMachine: string | null,
  engineerGone = false,
  scanReason: string | null = null,
) {
  const dir = tempDir("devd-gone-verifier-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (id: string, machine: string, status: "running" | "gone", verifier: boolean) =>
    store.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine,
      runtime: "fake",
      handle: id,
      cwd: dir,
      status,
      started_at: T0,
      ...(verifier ? { verifier: true } : {}),
    });
  if (engineerMachine !== null)
    add(
      "00000000-0000-4000-8000-000000000001",
      engineerMachine,
      engineerGone ? "gone" : "running",
      false,
    );
  if (engineerGone) store.recordSessionExit("00000000-0000-4000-8000-000000000001", null);
  // An open card in the cache, so a gone Engineer is resumed.
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "In Progress",
    state_name: "In Progress",
    url: "",
    refreshed_at: T0,
  });
  add("00000000-0000-4000-8000-000000000002", "hq", "gone", true);
  const config = Config.parse({
    machines: {
      hq: { slots: 4 },
      w2: { slots: 1, ssh: { host: "127.0.0.1", user: "u", key: join(dir, "k"), port: 22 } },
    },
    projects: { p1: { repo: "/r/o/p" } },
  });
  const runner = new StubRunner();
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    machines: config.machines,
    maxEngineers: 4,
    ensure: async () => ok(undefined),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const ctx: TickCtx = {
    config,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          rows: [{ card_id: "A-1", machine: "hq", attention: "gone", exit_reason: scanReason }],
        }),
        stderr: "",
      }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const noSession = () =>
    store
      .eventsOfKind("tick.error")
      .filter((e) => String(e.data.error).includes("no session for A-1 on hq"));
  return { ctx, noSession, runner };
}

test("an Engineer row on another machine stops the no-session record", async () => {
  const w = world("w2");
  await produceRules("p1", w.ctx);
  expect(w.noSession()).toHaveLength(0);
});

test("with no Engineer row anywhere the record is written", async () => {
  const w = world(null);
  await produceRules("p1", w.ctx);
  expect(w.noSession()).toHaveLength(1);
});

test("a gone Engineer on another machine is resumed from the gone verifier row", async () => {
  // The verifier row says blocked; the Engineer's own exit decides, and it is a plain crash.
  const w = world("w2", true, "blocked");
  await produceRules("p1", w.ctx);
  expect(w.noSession()).toHaveLength(0);

  expect(w.runner.resumes).toEqual(["00000000-0000-4000-8000-000000000001"]);
});
