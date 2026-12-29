/** The tick recovers a crashed Engineer only when its project lists the card. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { passTodoCards } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const SID = "00000000-0000-4000-8000-000000000051";
const CARD = "A-51";
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

function world(list: string[] | undefined) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  const machines: NonNullable<Config["machines"]> = {
    hq: { slots: 4 },
    w1: {
      slots: 2,
      ssh: { host: "h", user: "u", key: "/k" },
      provider: { kind: "gce", project: "g", zone: "z", instance: "i", account: "a" },
      repos: { p: ["/w1/p"] },
    },
  };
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
    projects: {
      p: { repo: "/r", connection: "c", ...(list === undefined ? {} : { issue_allowlist: list }) },
    },
    machines,
    maxEngineers: 4,
  };
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker(STATES);
  passTodoCards(fake, (f) => f(store));
  fake.put(CARD, "In Progress", "crashed");
  const { factory } = fakeFactory({ c: fake });
  const runner = new StubRunner();
  insertOpen(store, {
    session_id: SID,
    name: `eng:${CARD}`,
    role: "engineer",
    card_id: CARD,
    project: "p",
    machine: "w1",
    runtime: "fake",
    handle: "h",
    cwd: "/w1/p-51",
    status: "running",
    started_at: START,
  });
  store.recordSessionExit(SID, null);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines,
    config,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const row = {
    project: "p",
    card_id: CARD,
    machine: "w1",
    attention: "gone",
    exit_reason: null,
    blocked_reason: null,
    unread_count: 0,
  };
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [row] }), stderr: "" }),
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
  const tick = async () => {
    await produceRules("p", ctx);
    clock.advance(120_000);
  };
  return { tick, runner, store };
}

test("a crashed Engineer of a listed card, or of a project with no list, is resumed", async () => {
  for (const list of [[CARD], undefined]) {
    const w = world(list);
    await w.tick();
    await w.tick();
    expect(w.runner.resumes).toEqual([SID]);
  }
});

test("a crashed Engineer of an unlisted card, or under an empty list, is not resumed", async () => {
  for (const list of [["A-52"], []]) {
    const w = world(list);
    await w.tick();
    await w.tick();
    expect(w.runner.resumes).toEqual([]);
    expect(w.store.eventsOfKind("tick.act").filter((e) => e.data.action === "resume")).toEqual([]);
  }
});
