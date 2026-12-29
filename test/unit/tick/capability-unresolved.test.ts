/**
 * A build card id of the `unresolved` namespace is resolved by the project's tracker connection,
 * or held by name: never skipped without an event.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The code under test is loaded by name, so that a tree without it fails by assertion, not by import.
const noStep = async (): Promise<void> => {};
const stepModule: { capabilityStep?: (ctx: TickCtx) => Promise<void> } = await import(
  "../../../src/tick/capability.ts"
).catch(() => ({}));
const landedModule: {
  openCannotJudgeBlocker?: (ctx: TickCtx, project: string, card: string, commit: string) => void;
} = await import("../../../src/tick/verify-landed.ts");
const capabilityStep = stepModule.capabilityStep ?? noStep;
const openCannotJudgeBlocker = landedModule.openCannotJudgeBlocker ?? (() => {});

const T0 = 1_800_000_000_000;
const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A strict tracker that holds the project of the cards. */
class Tracker extends FakeTracker {
  constructor() {
    super(STATES);
    this.strict = true;
    this.projectList = [{ id: "pid", name: "p", url: "u" }];
  }
}

type Cause = { kind?: string; resource: string; project?: string | null; evidence?: string };

function world(connected = true) {
  const dir = tempDir();
  const clock = new FakeClock(T0);
  const path = join(dir, "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const raw = new Database(path);
  const tracker = new Tracker();
  const { factory } = fakeFactory({ c: tracker });
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Todo", in_review: "Todo", done: "Done" },
      },
    },
    projects: { p: connected ? { repo: "/r", connection: "c" } : { repo: "/r" } },
    machines: { hq: { slots: 1 } },
    maxEngineers: 1,
  };
  const runner = new StubRunner();
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life: {
      store,
      runner,
      runnerFor: () => runner,
      machines: config.machines ?? {},
      maxEngineers: 1,
      clock,
      lockDir: join(dir, "locks"),
      rolesDir: tempDir(),
      ensure: async () => ({ ok: true, value: undefined }),
    },
    version: "0.0.0",
    env: { HOME: dir, K: "key" },
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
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
    escalation: { to: ["tl", "em", "owner"], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  let sha = 0;
  const verdict = (card: string, causes: Cause[], extra: unknown[] = []) => {
    sha++;
    tracker.put(card, "Backlog");
    const commit = String(sha).padStart(40, "0");
    raw.run(
      "INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at) VALUES (?, ?, 'CANNOT_JUDGE', ?, ?)",
      [
        card,
        commit,
        JSON.stringify([
          ...causes.map((c, i) => ({
            n: i + 1,
            verdict: "CANNOT_JUDGE",
            evidence: c.evidence ?? `no ${c.resource} for ${card}`,
            cause: {
              kind: c.kind ?? "test-environment",
              resource: c.resource,
              ...(c.project === null ? {} : { project: c.project ?? "p" }),
            },
          })),
          ...extra,
        ]),
        clock.now(),
      ],
    );
    return commit;
  };
  const events = (kind: string) => store.eventsOfKind(kind);
  return {
    ctx,
    store,
    clock,
    tracker,
    verdict,
    events,
    ticks: async (n: number) => {
      for (let i = 0; i < n; i++) await capabilityStep(ctx);
    },
  };
}

function seeded(connected: boolean) {
  const w = world(connected);
  w.verdict("MOX-1", [{ resource: "rig-x" }]);
  w.store.appendEvent("capability.created", {
    project: "p",
    resource: "rig-x",
    card: "unresolved_AGX-95",
  });
  w.tracker.put("AGX-95", "Backlog");
  return w;
}

describe("a build card id of the unresolved namespace", () => {
  test("is resolved by the project connection and linked once", async () => {
    const w = seeded(true);
    const blocks = () => w.tracker.calls.filter((c) => c.op === "addBlocks");
    await w.ticks(1);
    expect(w.events("capability.linked")).toHaveLength(1);
    expect(w.events("capability.linked")[0]?.data.capability).toBe("AGX-95");
    expect(blocks()).toHaveLength(1);
    expect(blocks()[0]).toMatchObject({ id: "AGX-95", other: "MOX-1" });
    await w.ticks(2);
    expect(w.events("capability.linked")).toHaveLength(1);
    expect(blocks()).toHaveLength(1);
    expect(w.events("tick.capability-held")).toHaveLength(0);
    expect(w.events("verify.reopened")).toHaveLength(0);
  });

  test("is held by name once when no connection can name it", async () => {
    const w = seeded(false);
    await w.ticks(3);
    const held = w.events("tick.capability-held");
    expect(held).toHaveLength(1);
    expect(held[0]?.data).toMatchObject({
      capability: "unresolved_AGX-95",
      project: "p",
      cards: ["MOX-1"],
      reason: "build-card-id-unresolved",
    });
    expect(w.events("capability.linked")).toHaveLength(0);
    const blockers = w.store.listBlockers({ card: "MOX-1" });
    expect(JSON.stringify(blockers)).toContain("build card id cannot resolve");
  });

  test("the verdict blocker says so", async () => {
    const w = seeded(false);
    const commit = w.store.newestPmvVerdicts()[0]?.commit_sha ?? "";
    openCannotJudgeBlocker(w.ctx, "p", "MOX-1", commit);
    expect(JSON.stringify(w.store.listBlockers({ card: "MOX-1" }))).toContain(
      "build card id cannot resolve",
    );
  });
});
