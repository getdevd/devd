import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { type SessionRow, Store } from "../../../src/core/store.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import type { FlagWritten, TickCtx } from "../../../src/tick/pass.ts";
import { newTally, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";
import { forbidWideTickReads } from "../../helpers/wide-reads.ts";

forbidWideTickReads();

const MIN = 60_000;
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-qa", name: "In QA" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
  { id: "s-duplicate", name: "Duplicate", type: "duplicate" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;

type Put = {
  order?: number;
  milestone?: string | null;
  project?: string;
  blockers?: string[];
  done?: string[];
};

async function rig(machines = false) {
  const { idleWork } = await import("../../../src/tick/stuck.ts");
  const landed = await import("../../../src/tick/landed-stuck.ts").catch(() => null);
  const landedNoVerifier = landed?.landedNoVerifier ?? (() => undefined);
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker(STATES);
  fake.projectList = [{ id: "pid", name: "p", url: "u" }];
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
    ...(machines ? { machines: { hq: { slots: 1 } } } : {}),
  };
  const o = Store.open(path, clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  const sent: { to: string; text: string }[] = [];
  const put = (id: string, state: string, p: Put = {}) => {
    if (state === "Todo") {
      store.addSpecReview({
        card_id: id,
        round: 1,
        verdict: "PASS",
        reply: "",
        draft_sha256: "0".repeat(64),
        draft: null,
      });
      seedSpecState(store, id, "PASS");
    }
    return fake.put(id, state, `card ${id}`, "", {
      milestone: p.milestone === undefined ? "M4" : p.milestone,
      milestoneOrder: p.milestone === null ? null : (p.order ?? 4),
      project: p.project ?? "p",
      projectId: "pid",
      blockedBy: [
        ...(p.blockers ?? []).map((b) => ({ id: LinearId.parse(b), done: false })),
        ...(p.done ?? []).map((b) => ({ id: LinearId.parse(b), done: true })),
      ],
    });
  };
  const session = (name: string, status: SessionRow["status"], project = "p", verifier = false) =>
    store.insertSession({
      session_id: `s-${name}-${project}-${status}`,
      name,
      role: name === "em" ? "em" : name.startsWith("tl") ? "tl" : "engineer",
      card_id: name.startsWith("eng:") ? name.slice(4) : null,
      project: name === "em" ? null : project,
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status,
      started_at: clock.now(),
      ...(verifier === true ? { verifier } : {}),
    });
  const never = async (): Promise<never> => {
    throw new Error("the idle-work rule makes no such call");
  };
  const ctx = (): TickCtx => ({
    config,
    env: { K: "k" },
    tracker: factory,
    store,
    unlocked: (body) => body(),
    lockLost: null,
    life: { store, clock, runner: new StubRunner(), lockDir: dir, rolesDir: dir },
    version: "0",
    seams: { scan: never, raiseCap: never, spawn: never, worker: { live: never, stopUnit: never } },
    tell: async (argv, before) => {
      before?.();
      sent.push({ to: String(argv[1]), text: String(argv[2]) });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const handed: FlagWritten[] = [];
  const pass = () =>
    tickProject("p", ctx(), async (project, c) => {
      const flags: FlagWritten[] = [];
      landedNoVerifier(c, project, flags);
      await idleWork(c, project, flags);
      handed.push(...flags);
      return flags;
    });
  const advance = (min: number) => clock.advance(min * MIN);
  const flags = () => store.eventsOfKind("tick.flag");
  const settle = async (min = 60) => {
    await pass();
    advance(min);
    await pass();
  };
  // The tracker must know a landed card: a card it reports as not found gets no flag.
  const land = (card: string) => {
    if (!fake.cards.has(card)) fake.put(card, "In Progress", `card ${card}`, "");
    return store.appendEvent("card.landed", { card, connection: "c", commit: "abc" });
  };
  return {
    config,
    now: () => clock.now(),
    land,
    put,
    session,
    pass,
    advance,
    flags,
    settle,
    sent,
    store,
    fake,
    handed,
  };
}

const landedLine = (r: Awaited<ReturnType<typeof rig>>) =>
  r.flags().filter((f) => String(f.data.key).startsWith("landed-no-verifier:"));

describe("a landed card with no verifier", () => {
  test("is flagged once after 30 minutes and the digest lists it", async () => {
    const r = await rig();
    r.land("A-1");
    r.advance(29);
    await r.pass();
    expect(landedLine(r)).toHaveLength(0);
    r.advance(1);
    await r.pass();
    await r.pass();
    expect(landedLine(r)).toHaveLength(1);
    expect(String(landedLine(r)[0]?.data.text)).toContain("A-1");
    const digest = buildOwnerDigest(r.store, r.config, {}, r.now(), { write: false });
    expect(digest.stuck.em).toHaveLength(1);
    expect(digest.stuck.em[0]).toContain("A-1");
  });

  test("is not flagged with a live verifier, and not when Done", async () => {
    const r = await rig();
    r.land("A-1");
    r.land("A-2");
    r.session("eng:A-1", "running", "p", true);
    r.store.appendEvent("card.done", { card: "A-2" });
    r.advance(31);
    await r.pass();
    expect(landedLine(r)).toHaveLength(0);
  });
});

describe("zero Engineers", () => {
  test("every open card parked: the flag gives the reason parked", async () => {
    const r = await rig();
    r.session("tl:p", "running");
    r.put("A-5", "Todo");
    r.store.appendEvent("card.parked", {
      card: "A-5",
      project: "p",
      reason: "waits",
      by: "operator",
      until: null,
    });
    await r.settle();
    expect(r.flags()).toHaveLength(1);
    expect(String(r.flags()[0]?.data.text)).toContain("Zero Engineers; reason: parked.");
  });

  test("a ready card and no free slot: the reason is no free slot", async () => {
    const r = await rig(true);
    r.session("tl:p", "running");
    r.put("A-5", "Todo");
    await r.settle();
    expect(r.flags()).toHaveLength(1);
    expect(String(r.flags()[0]?.data.text)).toContain("Zero Engineers; reason: no free slot.");
  });

  test("no open cards and no Engineer: no flag", async () => {
    const r = await rig(true);
    r.session("tl:p", "running");
    await r.settle();
    expect(r.flags()).toHaveLength(0);
  });
});
