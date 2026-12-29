/** The focus fallback: an idle slot starts an allowlisted card outside the focus when no focused card can. */
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { fillSlots, type SlotCtx } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const OK = { exitCode: 0, stdout: "", stderr: "" };
const PickData = z.object({ card: z.string(), outcome: z.string(), reason: z.string() });
const FocusData = z.object({
  current: z.string().optional(),
  next: z.string().optional(),
  refused: z.array(z.object({ card: z.string(), reason: z.string() })),
});

/** One focus epic A-1; `allow` is the project issue_allowlist; `slots` Engineers may still start. */
function world(slots: number, allow: string[] | null, epics: string[] = ["A-1"]) {
  const dir = tempDir();
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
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
      p: {
        repo: "/r/p",
        connection: "c",
        focus_epic: epics,
        ...(allow === null ? {} : { issue_allowlist: allow }),
        max_engineers: slots,
      },
    },
    tick: { auto_spawn: true },
    machines: {
      hq: { slots: 4 },
      w1: { slots: 9, ssh: { host: "h", user: "u", key: "/k" }, repos: { p: ["/w1/p"] } },
    },
  };
  const clock = new FakeClock(START);
  const store = Store.open(join(dir, "devd.db"), clock);
  if (!store.ok) throw new Error(store.error.kind);
  const tracker = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: tracker });
  const runner: SessionRunner = new StubRunner();
  runner.probeLive = async () => ok(true);
  store.value.insertSession({
    session_id: "tl-p",
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: "tl-p",
    cwd: "/unused",
    status: "running",
    started_at: START,
    secret_hash: "a".repeat(64),
  });
  const spawned: string[] = [];
  const ctx: SlotCtx = {
    config,
    env: { HOME: dir, K: "key" },
    tracker: factory,
    store: store.value,
    life: { clock, runner },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: newTally(),
    seams: {
      spawn: async (argv: readonly string[]) => {
        spawned.push(String(argv[3]));
        return OK;
      },
    },
    tell: async () => OK,
  };
  const urgent = new Set<string>();
  const noSpec = new Set<string>();
  /** A ready card whose spec passed, under a step epic, with the ids of its open blockers. */
  const card = (id: string, parent: string | null, ...blockers: string[]) => {
    tracker.put(id, "Todo", `card ${id}`, "", {
      ...(parent === null ? {} : { parent }),
      priority: urgent.has(id) ? 1 : 3,
      blockedBy: blockers.map((b) => ({ id: LinearId.parse(b), done: false })),
    });
    if (noSpec.has(id)) return;
    store.value.addSpecReview({
      card_id: id,
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: "0".repeat(64),
      draft: null,
    });
    seedSpecState(store.value, id, "PASS");
  };
  const starts = () => store.value.eventsOfKind("tick.pick").map((e) => PickData.parse(e.data));
  const focus = () => store.value.eventsOfKind("tick.focus").map((e) => FocusData.parse(e.data));
  const reads = () => tracker.calls.filter((c) => c.op === "cardsInStates").length;
  const stateReads = () => tracker.calls.filter((c) => c.op === "states").length;
  return {
    tracker,
    card,
    urgent,
    noSpec,
    store: store.value,
    spawned,
    starts,
    focus,
    reads,
    stateReads,
    pass: () => fillSlots(ctx, "p"),
  };
}

const picks = (w: ReturnType<typeof world>) => w.starts().filter((p) => p.outcome === "start");

describe("focus fallback", () => {
  test("C1: no focused card can start, so the listed outside card starts and is claimed", async () => {
    const w = world(1, ["A-31"]);
    w.card("A-31", null);
    w.card("A-40", null); // outside the focus and not listed
    await w.pass();
    expect(w.spawned).toEqual(["A-31"]);
    expect(picks(w)[0]?.reason).toContain("focus fallback");
  });

  test("C1: a focus card that a start gate refuses lets the fallback card start", async () => {
    const w = world(1, ["A-11", "A-31"]);
    w.noSpec.add("A-11"); // no spec PASS: canStart refuses it
    w.card("A-11", "A-1");
    w.card("A-31", null);
    await w.pass();
    expect(w.spawned).toEqual(["A-31"]);
  });

  test("C1: of two eligible outside cards the first in pick order starts", async () => {
    const w = world(1, ["A-31", "A-32"]);
    w.urgent.add("A-32");
    w.card("A-31", null);
    w.card("A-32", null);
    await w.pass();
    expect(w.spawned).toEqual(["A-32"]);
  });

  test("C2: a project with no allowlist gives no fallback pick", async () => {
    const w = world(1, null);
    w.card("A-31", null);
    await w.pass();
    expect(w.spawned).toEqual([]);
  });

  test("C2: a ready card outside the allowlist is never picked", async () => {
    const w = world(2, ["A-31"]);
    w.card("A-31", null);
    w.card("A-40", null);
    await w.pass();
    expect(w.spawned).toEqual(["A-31"]);
  });

  test("C3: a startable focus card goes before any fallback card", async () => {
    const w = world(1, ["A-11", "A-31"]);
    w.card("A-11", "A-1");
    w.card("A-31", null);
    await w.pass();
    expect(w.spawned).toEqual(["A-11"]);
  });

  test("C3: a fallback card with an unmet dependency is not picked", async () => {
    const w = world(1, ["A-31"]);
    w.card("A-31", null, "A-90");
    await w.pass();
    expect(w.spawned).toEqual([]);
  });

  test("C3: a parked fallback card is not picked", async () => {
    const w = world(1, ["A-31", "A-32"]);
    w.card("A-31", null);
    w.card("A-32", null);
    w.store.appendEvent("card.parked", {
      card: "A-31",
      project: "p",
      reason: "operator",
      by: "owner",
      until: null,
    });
    await w.pass();
    expect(w.spawned).toEqual(["A-32"]);
  });
});
