/**
 * A "cannot judge" verdict for a missing test environment gets one build card per project and
 * resource, linked as a blocker of every waiting card; the card's Done reopens each verification
 * once. No timer, age or count reopens it.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import type { TrackerError } from "../../../src/trackers/tracker.ts";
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
const HOUR = 3_600_000;
const STATES = [
  { id: "s-back", name: "Backlog", type: "backlog" },
  { id: "s-done", name: "Done", type: "completed" },
];

const TIMEOUT: TrackerError = {
  kind: "request-failed",
  detail: "Linear request timed out after 30000 ms",
};

/** A tracker that holds its project and, when told, makes the card and then times out. */
class Tracker extends FakeTracker {
  timeoutAfterMaking = false;
  constructor() {
    super(STATES);
    this.strict = true;
    this.projectList = [{ id: "pid", name: "p", url: "u" }];
  }
  override async createCard(input: Parameters<FakeTracker["createCard"]>[0]) {
    const made = await super.createCard(input);
    if (this.timeoutAfterMaking && made.ok) return err(TIMEOUT);
    return made;
  }
}

type Cause = { kind?: string; resource: string; project?: string | null; evidence?: string };

function world() {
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
    projects: { p: { repo: "/r", connection: "c" } },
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
  const setState = (card: string, state: string) =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: card,
      state_id: state,
      state_name: state,
      url: "u",
      refreshed_at: clock.now(),
    });
  const creates = () => tracker.calls.filter((c) => c.op === "createCard");
  const events = (kind: string) => store.eventsOfKind(kind);
  return {
    ctx,
    store,
    clock,
    tracker,
    verdict,
    setState,
    creates,
    events,
    step: () => capabilityStep(ctx),
    ticks: async (n: number) => {
      for (let i = 0; i < n; i++) await capabilityStep(ctx);
    },
    merge: (from: string, into: string) =>
      store.appendEvent("gap.resource-merged", {
        project: "p",
        kind: "test-environment",
        from,
        into,
      }),
  };
}

describe("one build card per project and resource", () => {
  test("three cards of one resource, one by a merged name, and another resource", async () => {
    const w = world();
    w.merge("rig-old", "rig-x");
    w.verdict("A-1", [{ resource: "rig-x", evidence: "evidence one" }]);
    w.verdict("A-2", [{ resource: "rig-x", evidence: "evidence two" }]);
    w.verdict("A-3", [{ resource: "rig-old", evidence: "evidence three" }]);
    w.verdict("A-4", [{ resource: "rig-y" }]);
    await w.ticks(3);
    const calls = w.creates();
    expect(calls).toHaveLength(2);
    const x = calls.find((c) => c.op === "createCard" && c.title.endsWith("rig-x"));
    expect(x?.op === "createCard" && x.title).toBe("Build the test environment rig-x");
    const body = x?.op === "createCard" ? x.description : "";
    for (const s of ["A-1", "A-2", "A-3", "evidence one", "evidence two", "evidence three"])
      expect(body).toContain(s);
    expect(body.trimEnd().split("\n").at(-1)).toBe("Capability key: p/rig-x");
    expect(w.events("capability.card")).toHaveLength(2);
    expect(w.tracker.calls.filter((c) => c.op === "addBlocks")).toHaveLength(4);
    expect(w.events("capability.linked")).toHaveLength(4);
  });

  test("two calls in one tick file one card", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    w.verdict("A-2", [{ resource: "rig-x" }]);
    await Promise.all([w.step(), w.step()]);
    expect(w.creates()).toHaveLength(1);
    expect(w.events("capability.card")).toHaveLength(1);
  });

  test("another kind, or a cause with no project, files nothing", async () => {
    const w = world();
    for (const [i, kind] of ["credential", "human-action", "deploy", "spend", "decision"].entries())
      w.verdict(`A-${i + 10}`, [{ kind, resource: "thing" }]);
    w.verdict("B-1", [{ resource: "rig-z", project: null }]);
    await w.ticks(2);
    expect(w.creates()).toHaveLength(0);
    expect(w.events("capability.card")).toHaveLength(0);
    expect(w.tracker.calls.filter((c) => c.op === "addBlocks")).toHaveLength(0);
  });

  test("a typed refusal leaves the claim retryable", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    w.tracker.failOps.add("createCard");
    w.tracker.failOnlyWith = { kind: "bad-response", detail: "no milestone", noCard: true };
    await w.step();
    expect(w.creates()).toHaveLength(1);
    w.tracker.failOps.clear();
    await w.ticks(2);
    expect(w.creates()).toHaveLength(2);
    expect(w.events("capability.created")).toHaveLength(1);
    expect(w.store.listBlockers()).toHaveLength(0);
  });

  test("a timeout after the card was made leaves it unknown: later ticks adopt it", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    w.tracker.timeoutAfterMaking = true;
    await w.ticks(3);
    expect(w.creates()).toHaveLength(1);
    expect(w.events("capability.unknown")).toHaveLength(1);
    expect(w.events("capability.created")).toHaveLength(1);
    expect(
      w.store.listBlockers().filter((b) => b.cause === "build card creation unknown"),
    ).toHaveLength(1);
    expect(w.events("capability.linked")).toHaveLength(1);
  });

  test("a claim with no send creates after an empty search; a send with no card creates none", async () => {
    const claimed = world();
    claimed.verdict("A-1", [{ resource: "rig-x" }]);
    claimed.store.appendEvent("capability.card", { project: "p", resource: "rig-x" });
    await claimed.ticks(2);
    expect(claimed.creates()).toHaveLength(1);

    const sent = world();
    sent.verdict("A-1", [{ resource: "rig-x" }]);
    sent.store.appendEvent("capability.card", { project: "p", resource: "rig-x" });
    sent.store.appendEvent("capability.sending", { project: "p", resource: "rig-x" });
    await sent.ticks(3);
    expect(sent.creates()).toHaveLength(0);
    expect(sent.events("capability.unknown")).toHaveLength(1);
  });

  test("a merge after the card was filed makes a verdict for the new name join it", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-old" }]);
    await w.step();
    w.merge("rig-old", "rig-x");
    w.verdict("A-2", [{ resource: "rig-x" }]);
    await w.ticks(2);
    expect(w.creates()).toHaveLength(1);
    expect(w.events("capability.linked").map((e) => e.data.card)).toEqual(["A-1", "A-2"]);
  });

  test("an eligible verdict's blocker asks for no action", async () => {
    const w = world();
    const commit = w.verdict("A-1", [{ resource: "rig-x" }]);
    openCannotJudgeBlocker(w.ctx, "p", "A-1", commit);
    const [b] = w.store.listBlockers();
    expect(b?.detail ?? "").toContain("Nothing is asked of you");
    expect(b?.detail ?? "").not.toContain("devd pmv reopen");
    const other = w.verdict("A-2", [{ kind: "credential", resource: "key" }]);
    openCannotJudgeBlocker(w.ctx, "p", "A-2", other);
    expect(w.store.listBlockers().find((x) => x.card === "A-2")?.detail ?? "").toContain(
      "devd pmv reopen",
    );
  });
});

describe("the search before a create", () => {
  test("a search that fails is recorded as a tick error and the claim waits", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    w.tracker.failOps.add("cardsOfProject");
    await w.step();
    expect(w.creates()).toHaveLength(0);
    expect(
      w.store
        .eventsOfKind("tick.error")
        .map((e) => String(e.data.error))
        .join("\n"),
    ).toContain("build card search for rig-x");
    w.tracker.failOps.clear();
    await w.step();
    expect(w.creates()).toHaveLength(1);
  });

  test("cards older than the claim are not read one by one", async () => {
    const w = world();
    for (let i = 0; i < 5; i++)
      w.tracker.put(`OLD-${i}`, "Backlog", "old", "body", { projectId: "pid", createdAt: 1 });
    w.verdict("A-1", [{ resource: "rig-x" }]);
    await w.step();
    const reads = w.tracker.calls.filter((c) => c.op === "card" && c.id.startsWith("OLD-"));
    expect(reads).toHaveLength(0);
    expect(w.creates()).toHaveLength(1);
  });
});

describe("an uncertain create", () => {
  test("a failure the tracker does not call card-free leaves the claim unknown, not retried", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    w.tracker.failOps.add("createCard");
    w.tracker.failOnlyWith = { kind: "bad-response", detail: "unexpected" };
    await w.ticks(3);
    expect(w.creates()).toHaveLength(1);
    expect(w.events("capability.unknown")).toHaveLength(1);
  });

  test("a renamed build card is still adopted by its last line", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    w.tracker.timeoutAfterMaking = true;
    await w.step();
    const made = [...w.tracker.cards.values()].find((c) => c.title.startsWith("Build"));
    expect(made).toBeDefined();
    if (made !== undefined) w.tracker.cards.set(made.id, { ...made, title: "something else" });
    await w.ticks(2);
    expect(w.creates()).toHaveLength(1);
    expect(w.events("capability.created")).toHaveLength(1);
  });
});

describe("the reopen", () => {
  const noReopens = (w: ReturnType<typeof world>) => w.events("verify.reopened");

  test("nothing reopens by itself after 7 days; the Done move reopens once per card", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    w.verdict("A-2", [{ resource: "rig-x" }]);
    await w.step();
    w.clock.advance(7 * 24 * HOUR);
    await w.ticks(3);
    expect(noReopens(w)).toHaveLength(0);
    w.setState("FAKE-100", "Done");
    await w.step();
    const opened = noReopens(w);
    expect(opened.map((e) => e.data.card).sort()).toEqual(["A-1", "A-2"]);
    expect(
      opened.every((e) => e.data.reason === "capability FAKE-100 is Done" && e.data.by === "tick"),
    ).toBe(true);
    await w.ticks(2);
    expect(noReopens(w)).toHaveLength(2);
    expect(w.events("capability.reopened")).toHaveLength(2);
  });

  test("the same key again after the reopen files no card, reopens no more and tells the TL", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    await w.step();
    w.setState("FAKE-100", "Done");
    await w.step();
    expect(noReopens(w)).toHaveLength(1);
    w.clock.advance(HOUR);
    const again = w.verdict("A-1", [{ resource: "rig-x" }]);
    await w.ticks(2);
    expect(w.creates()).toHaveLength(1);
    expect(noReopens(w)).toHaveLength(1);
    openCannotJudgeBlocker(w.ctx, "p", "A-1", again);
    expect(w.store.listBlockers().find((b) => b.card === "A-1")?.detail ?? "").toContain(
      "was Done",
    );
  });

  test("a Canceled build card files no replacement and no reopen", async () => {
    const w = world();
    const commit = w.verdict("A-1", [{ resource: "rig-x" }]);
    await w.step();
    w.setState("FAKE-100", "Canceled");
    await w.ticks(3);
    expect(w.creates()).toHaveLength(1);
    expect(noReopens(w)).toHaveLength(0);
    openCannotJudgeBlocker(w.ctx, "p", "A-1", commit);
    expect(w.store.listBlockers()[0]?.detail ?? "").toContain("devd pmv reopen");
  });

  test("a build card that is already Done reopens at once for a new verdict", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    await w.step();
    w.setState("FAKE-100", "Done");
    w.clock.advance(HOUR);
    w.verdict("A-2", [{ resource: "rig-x" }]);
    await w.step();
    expect(w.creates()).toHaveLength(1);
    expect(noReopens(w).filter((e) => e.data.card === "A-2")).toHaveLength(1);
  });

  test("two causes wait for both build cards", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }, { resource: "rig-y" }]);
    await w.step();
    w.setState("FAKE-100", "Done");
    await w.ticks(2);
    expect(noReopens(w)).toHaveLength(0);
    w.setState("FAKE-101", "Done");
    await w.ticks(2);
    expect(noReopens(w)).toHaveLength(1);
  });

  test("a link that failed blocks the reopen until it succeeds", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }]);
    w.tracker.failOps.add("addBlocks");
    await w.step();
    w.setState("FAKE-100", "Done");
    await w.ticks(2);
    expect(w.creates()).toHaveLength(1);
    expect(noReopens(w)).toHaveLength(0);
    w.tracker.failOps.clear();
    await w.step();
    expect(noReopens(w)).toHaveLength(1);
  });

  test("a criterion with no stored cause, or another cause, is never reopened by devd", async () => {
    const w = world();
    w.verdict("A-1", [{ resource: "rig-x" }], [{ n: 9, verdict: "CANNOT_JUDGE", evidence: "old" }]);
    w.verdict("A-2", [{ resource: "rig-x" }, { kind: "credential", resource: "key" }]);
    await w.step();
    expect(w.events("capability.linked")).toHaveLength(2);
    w.setState("FAKE-100", "Done");
    await w.ticks(3);
    expect(noReopens(w)).toHaveLength(0);
  });
});
