/**
 * Only a card that devd may start counts as waiting with no Engineer: the audit check
 * `ready-no-engineer` is the one check for it, and the incident `no-engineers` is gone.
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { type AuditCtx, runAudit } from "../../../src/tick/audit.ts";
import { COS_INCIDENTS } from "../../../src/tick/cos-incidents.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { cosRig } from "../../helpers/cos-rig.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { GROOMED } from "../../helpers/tl-wake-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const STATES = [
  { id: "s-back", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const SPEC = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

type Setup = {
  /** Cards that are Todo with a passed spec review, by project. */
  readonly cards: Record<string, string>;
  readonly projects: Record<string, object>;
};

/** One audit world: one tracker connection per project, a TL per project, no Engineer. */
function auditWorld(setup: Setup) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const names = Object.keys(setup.projects);
  const trackers: Record<string, FakeTracker> = {};
  for (const name of names) {
    const fake = new FakeTracker(STATES);
    const card = setup.cards[name];
    if (card !== undefined) {
      fake.put(card, "Todo", "t", GROOMED);
      store.addSpecReview({
        card_id: card,
        round: 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: createHash("sha256").update(GROOMED).digest("hex"),
        draft: null,
      });
      seedSpecState(store, card, "PASS");
    }
    trackers[`c-${name}`] = fake;
  }
  const { factory } = fakeFactory(trackers);
  for (const [i, name] of names.entries())
    store.insertSession({
      session_id: `00000000-0000-4000-8000-0000000000b${i}`,
      name: `tl:${name}`,
      role: "tl",
      card_id: null,
      project: name,
      machine: "hq",
      runtime: "fake",
      handle: `h${i}`,
      cwd: tempDir(),
      status: "running",
      started_at: START,
    });
  const ctx: AuditCtx = {
    store,
    env: { HOME: tempDir(), KEY: "k" },
    tracker: factory,
    config: Config.parse({
      connections: Object.fromEntries(
        names.map((n) => [
          `c-${n}`,
          { kind: "linear", workspace: `w-${n}`, team: "A", api_key_env: "KEY", states: SPEC },
        ]),
      ),
      projects: Object.fromEntries(
        names.map((n) => [n, { repo: `/r/${n}`, connection: `c-${n}`, ...setup.projects[n] }]),
      ),
      tick: { auto_spawn: true, triage: { daily_cap: 0 } },
    }),
    life: { clock, runner: new StubRunner(), store, lockDir: tempDir(), rolesDir: tempDir() },
    tally: newTally(),
    failed: false,
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  let started = false;
  /** Runs a pass every 5 minutes for `minutes` more minutes; the first call starts with a pass now. */
  const run = async (minutes: number) => {
    if (!started) {
      started = true;
      await runAudit(ctx);
    }
    for (let left = minutes; left > 0; left -= 5) {
      clock.advance(5 * MIN);
      await runAudit(ctx);
    }
  };
  return { store, run };
}

const readyBlockers = (store: Store) =>
  store.listBlockers().filter((b) => b.detail.includes("ready-no-engineer"));

test("the incident list holds no incident for a waiting Todo card", () => {
  expect(COS_INCIDENTS.map((i) => i.name)).not.toContain("no-engineers");
});

test("a Todo card in the cache raises no incident and no owner decision in 20 minutes", async () => {
  const r = cosRig({
    connections: {
      one: { kind: "linear", workspace: "w", team: "A", api_key_env: "K1", states: SPEC },
    },
    projects: { devd: { repo: "/r/o/devd", connection: "one" } },
  });
  r.addEm();
  r.store.upsertTrackerCard({
    connection: "one",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s1",
    state_name: "Todo",
    url: "",
    refreshed_at: 1,
  });
  for (let at = 0; at <= 20; at++) {
    if (at > 0) r.clock.advance(MIN);
    await r.pass();
  }
  expect(r.store.eventsOfKind("tick.incident")).toHaveLength(0);
  expect(r.store.messagesOf(["em"]).filter((m) => m.message_class === "owner-decision")).toEqual(
    [],
  );
});

test("a card that is not on the allowlist opens no blocker", async () => {
  const w = auditWorld({
    cards: { p: "A-1" },
    projects: { p: { issue_allowlist: ["A-2"] } },
  });
  await w.run(20);
  expect(w.store.listBlockers()).toHaveLength(0);
});

test("a startable card in a project with auto_spawn off opens no blocker", async () => {
  const w = auditWorld({
    cards: { p: "A-1" },
    projects: { p: { tick: { auto_spawn: false } } },
  });
  await w.run(20);
  expect(w.store.listBlockers()).toHaveLength(0);
});

test("a startable card in a project with automatic start on opens one blocker after 10 minutes", async () => {
  const w = auditWorld({ cards: { p: "A-1" }, projects: { p: {} } });
  await w.run(5);
  expect(readyBlockers(w.store)).toHaveLength(0);
  await w.run(5);
  expect(readyBlockers(w.store)).toHaveLength(1);
  expect(readyBlockers(w.store)[0]?.owner).toBe("tl:p");
  expect(w.store.messagesOf(["em"]).filter((m) => m.message_class === "owner-decision")).toEqual(
    [],
  );
});

for (const offFirst of [true, false]) {
  test(`with a startable card in both kinds of project, the blocker names the automatic one (off first: ${offFirst})`, async () => {
    const off: [string, object] = ["off", { tick: { auto_spawn: false } }];
    const on: [string, object] = ["on", {}];
    const w = auditWorld({
      cards: { off: "A-1", on: "B-1" },
      projects: Object.fromEntries(offFirst ? [off, on] : [on, off]),
    });
    await w.run(15);
    const found = readyBlockers(w.store);
    expect(found).toHaveLength(1);
    expect(found[0]?.card).toContain("B-1");
    expect(found[0]?.card).not.toContain("A-1");
  });
}
