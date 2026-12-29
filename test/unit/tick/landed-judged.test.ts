import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config, Connection } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import { landedNoVerifier } from "../../../src/tick/landed-stuck.ts";
import type { FlagWritten, TickCtx } from "../../../src/tick/pass.ts";
import { newTally, tickProject } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];
const CONN = {
  kind: "linear",
  workspace: "w",
  team: "A",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
} satisfies Connection;
const USAGE = { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 };

function rig() {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const fake = new FakeTracker(STATES);
  const { factory } = fakeFactory({ c: fake });
  const config: Config = {
    connections: { c: CONN },
    projects: { p: { repo: "/r", connection: "c" } },
  };
  const o = Store.open(join(dir, "devd.db"), clock);
  if (!o.ok) throw new Error(o.error.kind);
  const store = o.value;
  const never = async (): Promise<never> => {
    throw new Error("the rule makes no such call");
  };
  const sent: string[] = [];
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
      sent.push(String(argv[2]));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    escalation: { to: ["tl", "em", "owner"], afterTicks: 3, noticesPerHour: 1000 },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  });
  const pass = () =>
    tickProject("p", ctx(), async (project, c) => {
      const flags: FlagWritten[] = [];
      await landedNoVerifier(c, project, flags);
      return flags;
    });
  const land = (card: string, commit: string, state = "Todo") => {
    if (!fake.cards.has(card)) fake.put(card, state, `card ${card}`, "");
    store.appendEvent("card.landed", { card, connection: "c", commit });
  };
  const verdict = (card: string, commit: string, v: "PASS" | "FAIL" | "CANNOT_JUDGE") =>
    store.recordPmvVerdict(
      { card_id: CardId.parse(card), commit_sha: commit, verdict: v, criteria: "[]" },
      USAGE,
    );
  const notices = (card: string) =>
    store
      .eventsOfKind("tick.flag")
      .filter((f) => String(f.data.key).startsWith("landed-no-verifier:") && f.data.card === card)
      .length;
  const digest = () =>
    buildOwnerDigest(store, config, {}, clock.now(), { write: false }).stuck.em.join("\n");
  return { clock, store, pass, land, verdict, notices, digest };
}

describe("a landing that has a verdict gets no missing-verifier notice", () => {
  test("PASS, FAIL and CANNOT_JUDGE give none; no verdict gives one", async () => {
    const r = rig();
    r.land("A-1", OLD);
    r.land("A-2", OLD, "In Progress");
    r.land("A-3", OLD);
    r.land("A-4", OLD);
    r.verdict("A-1", OLD, "PASS");
    r.verdict("A-2", OLD, "FAIL");
    r.verdict("A-3", OLD, "CANNOT_JUDGE");
    r.clock.advance(31 * MIN);
    await r.pass();
    await r.pass();
    for (const c of ["A-1", "A-2", "A-3"]) {
      expect(r.notices(c)).toBe(0);
      expect(r.digest()).not.toContain(c);
    }
    expect(r.notices("A-4")).toBe(1);
    expect(r.digest()).toContain("A-4");
  });

  test("a verdict older than a reopen does not count", async () => {
    const r = rig();
    r.land("A-1", OLD);
    r.verdict("A-1", OLD, "PASS");
    r.clock.advance(MIN);
    r.store.appendEvent("verify.reopened", { card: "A-1", by: "ops" });
    r.clock.advance(31 * MIN);
    await r.pass();
    expect(r.notices("A-1")).toBe(1);
  });

  test("a verdict of the previous commit does not count for the newest", async () => {
    const r = rig();
    r.land("A-1", OLD);
    r.verdict("A-1", OLD, "PASS");
    r.land("A-1", NEW);
    r.clock.advance(31 * MIN);
    await r.pass();
    expect(r.notices("A-1")).toBe(1);
    expect(r.digest()).toContain("A-1");
  });

  test("a notice sent first and a verdict later leaves the digest", async () => {
    const r = rig();
    r.land("A-1", OLD);
    r.clock.advance(31 * MIN);
    await r.pass();
    expect(r.notices("A-1")).toBe(1);
    expect(r.digest()).toContain("A-1");
    r.verdict("A-1", OLD, "PASS");
    expect(r.digest()).not.toContain("A-1");
  });
});
