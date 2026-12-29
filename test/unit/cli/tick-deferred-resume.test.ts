import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { Deferred } from "../../../src/core/deferred.ts";
import { ok } from "../../../src/core/result.ts";
import type { SessionRow, Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const unexpected = async (): Promise<never> => {
  throw new Error("not scripted");
};

/** A runner that only records resumes. */
class Scripted implements SessionRunner {
  readonly starts: string[];
  constructor(starts: string[]) {
    this.starts = starts;
  }
  start = unexpected;
  usage: SessionRunner["usage"] = async () => ok(null);
  buckets: SessionRunner["buckets"] = async () => ok(null);
  idle = unexpected;
  pane = unexpected;
  sendKeys = unexpected;
  activity = unexpected;
  machineSessions = unexpected;
  outsideWork = unexpected;
  detach = unexpected;
  once = unexpected;
  status: SessionRunner["status"] = async () => ok("running");
  stop: SessionRunner["stop"] = async () => ok("stopped");
  resume: SessionRunner["resume"] = async (ref) => {
    this.starts.push(ref.sessionId);
    return ok(undefined);
  };
}

/** Loads the function inside the test, so a base without the export fails by assertion. */
async function load() {
  const mod = await import("../../../src/cli/tick.ts");
  expect(mod.deliverPending).toBeDefined();
  return mod.deliverPending;
}

const SID = "00000000-0000-4000-8000-0000000000b1";

/** A store stub: only the named methods exist, and any other method throws when read. */
function fakeStore(methods: Record<string, unknown>): Store {
  return new Proxy(Object.create(null), {
    get(_target, name) {
      if (typeof name === "string" && name in methods) return methods[name];
      throw new Error(`fake store: unexpected use of ${String(name)}`);
    },
  });
}

const row: SessionRow = {
  session_id: SID,
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: "p1",
  machine: "hq",
  runtime: "claude",
  handle: "h",
  cwd: tempDir(),
  status: "gone",
  state: "stopped",
  substate: "unrecorded",
  seq: 1,
  started_at: 1,
  resumed_at: null,
  final_usage_at: null,
  exit_reason: null,
  input_tokens: null,
  cache_read_tokens: null,
  cache_creation_tokens: null,
  output_tokens: null,
  blocks_in_row: 0,
  idle_since: null,
  auto_resumes: 0,
  nudges_in_attempt: 0,
  stopping_since: null,
  unreachable_error: null,
  power_state: null,
  last_activity_at: null,
  liveness: null,
  unreachable_since: null,
  unreachable_from: null,
};

/** An in-memory store with one gone Engineer and one pending message; `listFails` makes the session list throw. */
function setup(refresh: () => Promise<string | null>, listFails = false) {
  const events: { kind: string; data: Record<string, unknown> }[] = [];
  const messages = [{ id: 1, to: "eng:A-1", text: "hello" }];
  const store = fakeStore({
    listSessions: () => {
      if (listFails) throw new Error("store broke");
      return [row];
    },
    liveSessions: () => {
      if (listFails) throw new Error("store broke");
      return [];
    },
    getSession: () => row,
    runningSessions: () => [],
    resumeGaveUp: () => false,
    landingCommit: () => null,
    getCard: () => null,
    specReviewsForCard: () => [],
    pointers: () => [],
    newestSessionNamed: () => row,
    hasCardDone: () => false,
    eachEventNewestFirst: () => {},
    getPmvHold: () => null,
    cardEventsOfKind: () => [],
    cardStageRow: () => ({ card: "A-1", stage: "in_progress", seq: 1, set_at: 0 }),
    cardStage: () => "in_progress",
    trackerCardRow: () => ({
      connection: "c",
      linear_id: "A-1",
      title: "t",
      state_id: "s",
      state_name: "In Progress",
      url: "u",
      refreshed_at: 1,
    }),
    pendingMessages: () => messages,
    addressesWithPending: () => new Set(messages.map((m) => m.to)),
    appendEvent: (kind: string, data: Record<string, unknown>) => {
      events.push({ kind, data });
    },
  });
  const starts: string[] = [];
  const refreshes = { n: 0 };
  const runner = new Scripted(starts);
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock: new FakeClock(0),
    lockDir: tempDir(),
    rolesDir: "/nonexistent",
    ensure: async () => ok(undefined),
    refreshCard: async () => {
      refreshes.n++;
      return refresh();
    },
  };
  const ctx = { store, life, failed: false, tally: newTally(), lockLost: null };
  const calls = {
    ended: () => false,
    skipSessionRecovery: false,
    uncheckedSessions: new Set<string>(),
  };
  const deps = { env: {}, err: () => {} };
  const errors = () => events.filter((e) => e.kind === "tick.error");
  return { ctx, calls, deps, starts, refreshes, errors, pending: () => messages };
}

describe("deliverPending and a deferred card read", () => {
  test("a Deferred records no tick.error and leaves the resume pending", async () => {
    const t = setup(async () => {
      throw new Deferred("pass already started 6 reads");
    });
    await (await load())(t.ctx, t.calls, t.deps);
    expect(t.refreshes.n).toBe(1);
    expect(t.errors()).toHaveLength(0);
    expect(t.pending()).toHaveLength(1);
    expect(t.starts).toHaveLength(0);
  });

  test("an ordinary Error is recorded as tick.error with stage session", async () => {
    const t = setup(async () => null, true);
    await (await load())(t.ctx, t.calls, t.deps);
    expect(t.errors()).toHaveLength(1);
    expect(t.errors()[0]?.data).toMatchObject({ stage: "session" });
    expect(JSON.stringify(t.errors()[0])).toContain("store broke");
  });
});
