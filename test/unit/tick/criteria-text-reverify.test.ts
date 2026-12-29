/** A corrected criterion that passes its text review starts one new verifier for an old verdict. */
import { describe, expect, test } from "bun:test";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { failedRounds } from "../../../src/flow/rounds.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import { C1, C2, world } from "../../helpers/verify-landed-world.ts";

type World = ReturnType<typeof world>;
type Entry = { n: number; verdict: "PASS" | "FAIL" | "CANNOT_JUDGE" };

const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
const head = "## Acceptance criteria\n\n";
const c1 = "C1 | kind: unit | assert: Local.\n";
const c2 = (assert: string) =>
  `C2 | kind: post-deploy | actor: verifier | host: local | output: /var/proofs/out.txt | assert: ${assert}\n`;
const c3 = (assert: string) => `C3 | kind: post-merge | assert: ${assert}\n`;
const text = (a2 = "Live.", a3 = "Main.", extra = "") => `${extra}${head}${c1}${c2(a2)}${c3(a3)}`;

const verdictOf = (entries: Entry[]) =>
  entries.some((e) => e.verdict === "FAIL")
    ? "FAIL"
    : entries.some((e) => e.verdict === "CANNOT_JUDGE")
      ? "CANNOT_JUDGE"
      : "PASS";

/** The running verifier of card `card` reports `entries` for `commit`. */
function report(w: World, entries: Entry[], card = "A-1", commit = C1, session?: string) {
  const id =
    session ??
    w.store.runningSessions().find((r) => r.verifier === true && r.card_id === card)?.session_id;
  w.store.recordPmvVerdict(
    {
      card_id: CardId.parse(card),
      commit_sha: commit,
      verdict: verdictOf(entries),
      criteria: JSON.stringify(entries.map((e) => ({ ...e, evidence: "seen" }))),
    },
    USAGE,
    undefined,
    id,
  );
  // A reopen is newer than the verdict only by a later time.
  w.clock.advance(1_000);
}

/** Saves the text of the card; with `pass`, the text review passes it. */
function edit(w: World, description: string, pass: boolean, card = "A-1") {
  w.store.saveCardText({
    card_id: LinearId.parse(card),
    connection: "c",
    title: "T",
    description,
    saved_at: 1,
  });
  if (pass) passReview(w, card);
}

function passReview(w: World, card = "A-1") {
  const rev = w.store.cardState(card)?.text_rev ?? 0;
  w.store.applySpecVerdict(card, rev, "PASS");
  expect(w.store.specPassed(card)).toBe(true);
}

const reopened = (w: World, card = "A-1") =>
  w.store.cardEventsOfKind(card, "verify.reopened").filter((e) => e.data.cause === "criteria-text");

/** A landed card with a running verifier, whose text passed its review. */
async function started() {
  const w = world();
  w.engineer();
  w.land(C1);
  passReview(w);
  await w.run();
  expect(w.spawned).toHaveLength(1);
  return w;
}

describe("a corrected criterion starts a new verifier by itself", () => {
  test("CANNOT_JUDGE: starts after the text review PASS, once", async () => {
    const w = await started();
    report(w, [
      { n: 2, verdict: "CANNOT_JUDGE" },
      { n: 3, verdict: "PASS" },
    ]);
    await w.run();
    await w.run();
    expect(w.spawned).toHaveLength(1);

    edit(w, text("Live, corrected."), false);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(reopened(w)).toHaveLength(0);

    passReview(w);
    await w.run();
    expect(reopened(w)).toHaveLength(1);
    expect(w.spawned).toHaveLength(2);
    await w.run();
    expect(w.spawned).toHaveLength(2);
    expect(reopened(w)).toHaveLength(1);
    expect(w.store.cardEventsOfKind("A-1", "verify.reopened").at(-1)?.data.by).toBe("tick");
    expect(w.errors()).toEqual([]);
  });

  test("a new verdict that is not PASS starts nothing until the text changes and passes again", async () => {
    const w = await started();
    report(w, [{ n: 2, verdict: "CANNOT_JUDGE" }]);
    await w.run();
    edit(w, text("Live, corrected."), true);
    await w.run();
    expect(w.spawned).toHaveLength(2);

    report(w, [{ n: 2, verdict: "CANNOT_JUDGE" }]);
    await w.run();
    await w.run();
    expect(w.spawned).toHaveLength(2);

    edit(w, text("Live, corrected twice."), false);
    await w.run();
    expect(w.spawned).toHaveLength(2);
    passReview(w);
    await w.run();
    expect(w.spawned).toHaveLength(3);
    expect(reopened(w)).toHaveLength(2);
  });

  test("the same text saved again, and a change outside the criteria, start nothing", async () => {
    const w = await started();
    report(w, [{ n: 2, verdict: "CANNOT_JUDGE" }]);
    await w.run();
    edit(w, text(), true);
    await w.run();
    edit(w, text("Live.", "Main.", "## Goal\n\nA new goal.\n\n"), true);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(reopened(w)).toHaveLength(0);
  });

  test("a change only to a criterion that passed starts nothing", async () => {
    const w = await started();
    report(w, [
      { n: 2, verdict: "CANNOT_JUDGE" },
      { n: 3, verdict: "PASS" },
    ]);
    await w.run();
    edit(w, text("Live.", "Main, changed."), true);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    expect(reopened(w)).toHaveLength(0);
  });

  test("a FAIL with one unchanged failed criterion keeps the send-back", async () => {
    const w = await started();
    report(w, [
      { n: 2, verdict: "FAIL" },
      { n: 3, verdict: "FAIL" },
    ]);
    edit(w, text("Live, corrected."), true);
    await w.run();
    await w.run();
    expect(reopened(w)).toHaveLength(0);
    expect(w.spawned).toHaveLength(1);
    expect(w.resumed).toHaveLength(1);
  });

  test("a FAIL whose failed criteria all changed starts one verifier and keeps the rounds", async () => {
    const w = await started();
    report(w, [
      { n: 2, verdict: "FAIL" },
      { n: 3, verdict: "PASS" },
    ]);
    await w.run();
    expect(failedRounds(w.store, "A-1")).toBe(1);
    edit(w, text("Live, corrected."), true);
    await w.run();
    expect(reopened(w)).toHaveLength(1);
    expect(w.spawned).toHaveLength(2);
    expect(failedRounds(w.store, "A-1")).toBe(1);
    await w.run();
    expect(w.spawned).toHaveLength(2);
  });

  test("a PASS verdict stays after a text change", async () => {
    const w = await started();
    report(w, [
      { n: 2, verdict: "PASS" },
      { n: 3, verdict: "PASS" },
    ]);
    await w.run();
    edit(w, text("Live, corrected.", "Main, changed."), true);
    await w.run();
    expect(w.store.getPmvVerdict("A-1", C1)?.verdict).toBe("PASS");
    expect(reopened(w)).toHaveLength(0);
    expect(w.spawned).toHaveLength(1);
  });

  test("a verdict that holds by waivers stays", async () => {
    const w = await started();
    report(w, [{ n: 2, verdict: "CANNOT_JUDGE" }]);
    await w.run();
    w.store.appendEvent("pmv.waived", {
      card: "A-1",
      commit: C1,
      criterion: 2,
      reason: "checked by hand",
      by: "tl",
    });
    edit(w, text("Live, corrected."), true);
    await w.run();
    expect(reopened(w)).toHaveLength(0);
    expect(w.spawned).toHaveLength(1);
  });

  test("a verdict with no stored hashes starts nothing", async () => {
    const w = world();
    w.engineer();
    w.land(C1);
    passReview(w);
    const session = w.verifierAt(1);
    w.store.appendEvent("verify.started", { card: "A-1", commit: C1, round: 1, seq: 1, session });
    report(w, [{ n: 2, verdict: "CANNOT_JUDGE" }], "A-1", C1, session);
    await w.run();
    edit(w, text("Live, corrected."), true);
    await w.run();
    await w.run();
    expect(reopened(w)).toHaveLength(0);
    expect(w.spawned).toHaveLength(0);
  });

  test("nothing is reopened while a verifier of the card runs", async () => {
    const w = await started();
    report(w, [{ n: 2, verdict: "CANNOT_JUDGE" }]);
    edit(w, text("Live, corrected."), true);
    await w.run();
    expect(reopened(w)).toHaveLength(0);
    expect(w.spawned).toHaveLength(1);
  });
});

describe("a release session of two cards", () => {
  test("the second card reports CANNOT_JUDGE; its corrected criterion starts one verifier", async () => {
    const tags: Record<string, string[]> = { "1.0.1": [C1, C2] };
    const git: GitRunner = async ({ args }) =>
      ok({
        exitCode: 0,
        stdout: args[0] === "tag" ? "v1.0.1\n" : "",
        stderr: "",
      });
    const w = world(null, { name: "hq", installed: true }, git, undefined, {
      version: "1.0.1",
      inTag: async (_repo, v, commits) => {
        const held = tags[v];
        return held === undefined ? null : commits.filter((c) => held.includes(c));
      },
    });
    const land = (id: string, commit: string) => {
      w.store.saveCardText({
        card_id: LinearId.parse(id),
        connection: "c",
        title: "T",
        description: text(),
        saved_at: 1,
      });
      const session = crypto.randomUUID();
      w.store.insertSession({
        session_id: session,
        name: `eng:${id}`,
        role: "engineer",
        card_id: id,
        project: "p",
        machine: "hq",
        runtime: "fake",
        handle: session,
        cwd: "/r",
        status: "gone",
        started_at: 1_000,
      });
      const card = CardId.parse(id);
      w.store.recordMerge({
        card_id: card,
        repo: Object.values(w.ctx.config.projects ?? {})[0]?.repo ?? "",
        merge_time: 1,
        card_class: "1-3",
      });
      w.clock.advance(60_000);
      w.store.appendEvent("card.landed", { card: id, connection: "c", seq: 1, commit, repos: [] });
      w.store.recordLanding(card, commit);
      passReview(w, id);
    };
    land("A-1", C1);
    land("B-1", C2);
    await w.run();
    expect(w.spawned).toHaveLength(1);
    const lead = w.store.runningSessions().find((r) => r.verifier === true);
    expect(lead).toBeDefined();
    const session = lead?.session_id;

    report(w, [{ n: 2, verdict: "PASS" }], "A-1", C1, session);
    report(w, [{ n: 2, verdict: "CANNOT_JUDGE" }], "B-1", C2, session);
    await w.run();
    await w.run();
    expect(w.spawned).toHaveLength(1);

    edit(w, text("Live, corrected."), true, "B-1");
    await w.run();
    expect(reopened(w, "B-1")).toHaveLength(1);
    expect(reopened(w, "A-1")).toHaveLength(0);
    expect(w.spawned).toHaveLength(2);
    await w.run();
    expect(w.spawned).toHaveLength(2);
    expect(w.errors()).toEqual([]);
  });
});
