/** A gone scan row finds its verifier row by the `ver:<card>` name on its own machine. */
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
const ENG = "00000000-0000-4000-8000-000000000001";
const OLD = "00000000-0000-4000-8000-000000000003";
const VER = "00000000-0000-4000-8000-000000000002";

function world(verName: string | null, oldGoneEngineerOnHq = false) {
  const dir = tempDir("devd-gone-ver-name-");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const add = (id: string, name: string, machine: string, status: "running" | "gone") =>
    store.insertSession({
      session_id: id,
      name,
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine,
      runtime: "fake",
      handle: id,
      cwd: dir,
      status,
      started_at: T0,
    });
  add(ENG, "eng:A-1", "w2", "running");
  if (oldGoneEngineerOnHq) {
    add(OLD, "eng:A-1", "hq", "gone");
    store.recordSessionExit(OLD, null);
  }
  if (verName !== null) {
    add(VER, verName, "hq", "gone");
    store.recordSessionExit(VER, null);
  }
  // An open card in the cache, so a gone Engineer would be resumed.
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "In Progress",
    state_name: "In Progress",
    url: "",
    refreshed_at: T0,
  });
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
          rows: [
            {
              card_id: "A-1",
              machine: "hq",
              attention: "gone",
              exit_reason: null,

              address: verName === null ? "hq/eng:A-1" : "hq/ver:A-1",
            },
          ],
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

test("a ver:<card> row on the scan machine is no session error and resumes nothing", async () => {
  const w = world("ver:A-1");
  await produceRules("p1", w.ctx);
  expect(w.noSession()).toHaveLength(0);
  expect(w.runner.resumes).toEqual([]);
});

test("a ver: row of another card is not matched", async () => {
  const w = world("ver:B-2");
  await produceRules("p1", w.ctx);
  expect(w.noSession()).toHaveLength(1);
});

test("with no verifier or Engineer row on the machine the error is written", async () => {
  const w = world(null);
  await produceRules("p1", w.ctx);
  expect(w.noSession()).toHaveLength(1);
});

test("an older gone Engineer row on the same machine is not resumed by the ver: row", async () => {
  const w = world("ver:A-1", true);
  await produceRules("p1", w.ctx);
  expect(w.noSession()).toHaveLength(0);
  // A resume of the old Engineer would be refused and recorded: the running Engineer holds the card.
  expect(w.ctx.store.eventsOfKind("tick.error")).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
});
