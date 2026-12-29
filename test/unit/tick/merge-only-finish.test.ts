import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LinearId } from "../../../src/core/ids.ts";
import { mergeOnlyHolds, outsideDone } from "../../../src/flow/acceptance.ts";
import { adoptLandedCards } from "../../../src/tick/adopt-landed.ts";
import { closeBlockedOfDoneCards } from "../../../src/tick/close-blocked.ts";
import { finishLanded } from "../../../src/tick/done.ts";
import { applyStageProjections } from "../../../src/trackers/stage.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const UNIT = "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\n";
const HEAD = "e".repeat(40);
const WEB = { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" };

/** A landed card of a repo with no environment and a card text with no verifier criterion. */
function setup(environment: object | null = null) {
  const w = world("no commit here", environment);
  const dir = w.ctx.env.HOME ?? "";
  const keyFile = join(dir, "linear.key");
  writeFileSync(keyFile, "key\n");
  Object.assign(w.ctx.config, { linear: { key_file: keyFile } });
  const fake = new FakeTracker(STATES);
  fake.put("A-1", "In Review", "Add the thing", "## Goal\n\nMake the thing work.\n");
  const { factory } = fakeFactory({ c: fake });
  Object.assign(w.ctx, { tracker: factory });
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "Add the thing",
    description: UNIT,
    saved_at: 2,
  });
  w.engineer();
  /** The reads and the merge of one `devd ship` pass, written before it finishes the landing. */
  const shipRead = (opts: { merged?: boolean; commit?: string } = {}) => {
    w.store.appendEvent("ship.checks-read", {
      card: "A-1",
      head: HEAD,
      rule: "all-runs",
      outcome: "merge",
      results: [{ name: "ci", source: "check-run", id: 7, state: "success" }],
    });
    if (opts.merged !== false)
      w.store.appendEvent("ship.merged", {
        card: "A-1",
        head: HEAD,
        merge_commit: opts.commit ?? C1,
        no_environment: true,
      });
  };
  const pass = async () => {
    adoptLandedCards(w.ctx);
    await w.run();
    await finishLanded(w.ctx, w.clock, "p");
  };
  const accepted = () => w.store.eventsOfKind("card.accepted");
  const verdicts = () => w.store.eventsOfKind("pmv.verdict");
  /** The poll's projection pass: sends the stage the tracker lacks. */
  const project = () =>
    applyStageProjections({
      store: w.store,
      clock: w.clock,
      logger: { log: () => {} },
      config: w.ctx.config,
      env: { HOME: dir, K: "k" },
      factory,
    });
  return { w, fake, shipRead, pass, project, accepted, verdicts };
}

describe("a merge-only landing", () => {
  test("is Done on the merge and its checks, with no verdict", async () => {
    const s = setup();
    s.shipRead();
    s.w.land(C1);
    await s.pass();
    expect(s.w.store.getPmvVerdict("A-1", C1)).toBeNull();
    expect(s.verdicts()).toEqual([]);
    expect(s.fake.cards.get("A-1")?.state.name).toBe("Done");
    const read = s.w.store.eventWhere("ship.checks-read", { card: "A-1" }, "newest");
    expect(s.accepted()).toHaveLength(1);
    expect(s.accepted()[0]?.data).toMatchObject({
      card: "A-1",
      kind: "merge-only",
      rule: "all-runs",
      head: HEAD,
      checks_event: read?.id,
    });
    expect(s.w.store.cardLandingState("A-1")).toMatchObject({ state: "done" });
    expect(s.w.errors()).toEqual([]);
  });

  test("closeout says the merge rested on green checks, not a post-merge check", async () => {
    const s = setup();
    s.shipRead();
    s.w.land(C1);
    await s.pass();
    const body = s.fake.comments[0]?.body ?? "";
    expect(body).toContain("merged with the repo's checks green");
    expect(body).not.toContain("the post-merge check passed");
  });

  test("without a ship.merged event gets the automatic PASS as before", async () => {
    const s = setup();
    s.shipRead({ merged: false });
    s.w.land(C1);
    await s.pass();
    expect(s.w.store.getPmvVerdict("A-1", C1)).toMatchObject({ verdict: "PASS", criteria: "[]" });
    expect(s.fake.cards.get("A-1")?.state.name).toBe("Done");
    expect(s.accepted().map((e) => e.data.kind)).toEqual(["pass"]);
    expect(s.fake.comments[0]?.body).toContain("the post-merge check passed");
  });

  test("a merge of another commit than the landing gets the automatic PASS", async () => {
    const s = setup();
    s.shipRead({ commit: C2 });
    s.w.land(C1);
    await s.pass();
    expect(s.accepted().map((e) => e.data.kind)).toEqual(["pass"]);
  });

  test("holds only while the repo config read now has no environment", async () => {
    const s = setup();
    s.shipRead();
    s.w.land(C1);
    expect(mergeOnlyHolds(s.w.store, "A-1", { noEnvironmentNow: true })).toBe(true);
    expect(mergeOnlyHolds(s.w.store, "A-1", { noEnvironmentNow: false })).toBe(false);
    // The repo gets an environment after the merge: the card waits for the deploy.
    const repo = s.w.ctx.config.projects?.p?.repo ?? "";
    writeFileSync(
      join(repo, ".devd", "config.json"),
      JSON.stringify({
        lint: ["true"],
        test: ["true"],
        test_report: "junit.xml",
        pmv_environment: WEB,
      }),
    );
    await s.pass();
    expect(s.accepted()).toEqual([]);
    expect(s.verdicts()).toEqual([]);
    expect(s.fake.cards.get("A-1")?.state.name).toBe("In Review");
  });

  test.skipIf(process.getuid?.() === 0)(
    "is not accepted while the repo config cannot be read",
    async () => {
      const s = setup();
      s.shipRead();
      s.w.land(C1);
      const folder = join(s.w.ctx.config.projects?.p?.repo ?? "", ".devd");
      chmodSync(folder, 0o000);
      try {
        await s.pass();
      } finally {
        chmodSync(folder, 0o755);
      }
      expect(s.accepted()).toEqual([]);
      expect(s.verdicts()).toEqual([]);
      expect(s.fake.cards.get("A-1")?.state.name).toBe("In Review");
      // Once the config can be read again the card is accepted.
      await s.pass();
      expect(s.accepted().map((e) => e.data.kind)).toEqual(["merge-only"]);
    },
  );

  test("the close of a blocked card and outsideDone wait for the accept", async () => {
    const s = setup();
    s.shipRead();
    s.w.land(C1);
    adoptLandedCards(s.w.ctx);
    // The tracker shows Done, but devd has not accepted the landing.
    s.fake.put("A-1", "Done");
    expect(outsideDone(s.w.store, "A-1", "c")).toBe(true);
    await closeBlockedOfDoneCards(s.w.ctx);
    expect(s.w.live()).toEqual(["engineer"]);
    s.fake.put("A-1", "In Review");
    await s.pass();
    expect(s.accepted()).toHaveLength(1);
    expect(outsideDone(s.w.store, "A-1", "c")).toBe(false);
    s.w.clock.advance(60 * 60 * 1000);
    await closeBlockedOfDoneCards(s.w.ctx);
    expect(s.w.live()).toEqual([]);
    // A later landing of the same commit, from a changed repository, needs its own acceptance.
    s.w.land(C1);
    expect(outsideDone(s.w.store, "A-1", "c")).toBe(true);
  });

  test("a landing with no ship.merged event and no verdict is outside", () => {
    const s = setup();
    s.shipRead({ merged: false });
    s.w.land(C1);
    expect(outsideDone(s.w.store, "A-1", "c")).toBe(true);
  });

  test("a failed tracker write is retried with one acceptance and a closed landing task", async () => {
    const s = setup();
    s.shipRead();
    s.w.land(C1);
    s.fake.failOps.add("setState");
    await s.pass();
    expect(s.fake.cards.get("A-1")?.state.name).toBe("In Review");
    s.fake.failOps.delete("setState");
    await s.pass();
    await s.project();
    expect(s.accepted()).toHaveLength(1);
    expect(s.w.store.cardLandingState("A-1")).toMatchObject({ state: "done" });
    expect(s.fake.cards.get("A-1")?.state.name).toBe("Done");
  });
});
