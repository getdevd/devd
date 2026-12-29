/** The hourly gap step: which causes make a gap, when the owner hears of one, and how a fix is checked. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { suppressedNeed } from "../../../src/core/gap.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { addOwnerNeed, meetOwnerNeed, unmetOwnerNeeds } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { requestEmDigest } from "../../../src/tick/em-digest.ts";
import { gapStep } from "../../../src/tick/gap.ts";
import { remindEmOfOwnerRequests } from "../../../src/tick/owner-reminder.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
/** 10:00 UTC: outside the default quiet hours (22:00 to 08:00). */
const T0 = Date.UTC(2026, 11, 8, 10, 0);
const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r", connection: "c" } },
};

function world(start = T0) {
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(start);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  let sha = 0;
  const raw = new Database(path);
  const gaps = () => store.listGaps();
  // A report of devd's own code to the owner is stored at em, so the two lists split by kind.
  const toOwner = () =>
    store
      .messagesOf(["em"])
      .filter(
        (m) =>
          m.from_addr === "tick" &&
          (m.message_kind === "gap-reported" || m.message_kind === "gap-reopened"),
      );
  const toEm = () =>
    store
      .messagesOf(["em"])
      .filter(
        (m) =>
          m.from_addr === "tick" &&
          !(m.message_kind === "gap-reported" || m.message_kind === "gap-reopened"),
      );
  return {
    store,
    raw,
    clock,
    gaps,
    toOwner,
    toEm,
    /** Stores a request with a cause; returns its id. */
    need: (card: string, kind: string | undefined, resource?: string) =>
      addOwnerNeed(store, {
        card,
        what: `free text of ${card}`,
        env: null,
        machine: "hq",
        project: "p",
        by: "eng",
        ...(kind === undefined || resource === undefined ? {} : { kind, resource }),
      }),
    /** Stores a verdict of a card; a card with a verdict has an Engineer in project p. */
    verdict: (
      card: string,
      verdict: string,
      cause?: { kind: string; resource: string; project?: string },
      withSession = true,
    ) => {
      if (withSession && store.sessionsNamed(`eng:${card}`).length === 0)
        insertOpen(store, {
          session_id: `s-${card}`,
          name: `eng:${card}`,
          role: "engineer",
          card_id: card,
          project: "p",
          machine: "hq",
          runtime: "fake",
          handle: card,
          cwd: dir,
          status: "running",
          started_at: T0,
        });
      sha++;
      raw.run(
        "INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at) VALUES (?, ?, ?, ?, ?)",
        [
          card,
          String(sha).padStart(40, "0"),
          verdict,
          JSON.stringify([{ n: 1, verdict, evidence: "e", ...(cause ? { cause } : {}) }]),
          clock.now(),
        ],
      );
    },
    step: () => gapStep(store, config, clock.now()),
    /** Runs the step at the next hour. */
    hourly: () => {
      clock.advance(HOUR);
      return gapStep(store, config, clock.now());
    },
  };
}

const CRED = (r: string) => ({ kind: "credential", resource: r });

describe("what makes a gap", () => {
  test("only a cause on 2 different cards counts, and a request with no cause counts nowhere", () => {
    const w = world();
    w.need("A-1", "credential", "one-card");
    w.need("A-2", "credential", "same-card");
    w.need("A-2", "credential", "same-card");
    w.need("A-3", "credential", "two-cards");
    w.need("B-3", "credential", "two-cards");
    w.need("A-4", "credential", "one-met");
    const met = w.need("B-4", "credential", "one-met");
    meetOwnerNeed(w.store, met, "owner");
    w.need("A-5", "credential", "newer-pass");
    w.verdict("B-5", "CANNOT_JUDGE", CRED("newer-pass"));
    w.clock.advance(1000);
    w.verdict("B-5", "PASS");
    w.need("A-6", undefined);
    w.need("B-6", undefined);
    w.step();
    const rows = w.gaps();
    expect(rows.map((g) => g.resource)).toEqual(["two-cards"]);
    expect(rows[0]?.cards).toEqual(["A-3", "B-3"]);
    expect(rows[0]?.state).toBe("reported");
  });

  test("a card whose newest verdict is cannot-judge counts with its cause", () => {
    const w = world();
    w.need("A-1", "credential", "key");
    w.verdict("B-1", "CANNOT_JUDGE", CRED("key"));
    w.step();
    expect(w.gaps()[0]?.cards.sort()).toEqual(["A-1", "B-1"]);
  });
});

describe("the report", () => {
  test("goes once at 2 cards, not at no change or 3, and again at 4", () => {
    const w = world();
    w.need("A-1", "credential", "key");
    w.need("B-1", "credential", "key");
    w.step();
    expect(w.toOwner()).toHaveLength(1);
    w.hourly();
    expect(w.toOwner()).toHaveLength(1);
    w.need("C-1", "credential", "key");
    w.hourly();
    expect(w.toOwner()).toHaveLength(1);
    w.need("D-1", "credential", "key");
    w.hourly();
    const texts = w.toOwner().map((m) => m.text);
    expect(texts).toHaveLength(2);
    for (const text of texts) {
      expect(text).toContain("Gap 1");
      expect(text).toContain("credential key");
      expect(text).toContain("store the secret where the agents can read it");
      expect(text.length).toBeLessThanOrEqual(600);
    }
    expect(texts[0]).toContain("blocks 2 cards");
    expect(texts[1]).toContain("blocks 4 cards");
  });

  test("a declined gap gives one message only at twice its count", () => {
    const w = world();
    w.need("A-1", "human-action", "tester-comment");
    w.need("B-1", "human-action", "tester-comment");
    w.step();
    const gap = w.gaps()[0];
    if (gap === undefined) throw new Error("no gap");
    w.store.addGapChange(gap.id, "answer", "owner", { answer: "decline", reason: "no" });
    w.store.saveGap({ ...gap, state: "declined" });
    w.need("C-1", "human-action", "tester-comment");
    w.hourly();
    expect(w.toOwner()).toHaveLength(1);
    w.need("D-1", "human-action", "tester-comment");
    w.hourly();
    const texts = w.toOwner().map((m) => m.text);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("automate the step as a smoke or real test");
    w.hourly();
    expect(w.toOwner()).toHaveLength(2);
  });

  test("a 60-character resource and long titles still leave the count and the recommendation", () => {
    const w = world();
    const resource = `${"r".repeat(59)}x`;
    for (const card of ["A-1", "B-1"])
      w.store.saveCardText({
        card_id: LinearId.parse(card),
        connection: "c",
        title: `${"t".repeat(300)}`,
        description: "",
        saved_at: w.clock.now(),
      });
    w.need("A-1", "deploy", resource);
    w.need("B-1", "deploy", resource);
    w.step();
    const text = w.toOwner()[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(600);
    expect(text).toContain(resource);
    expect(text).toContain("blocks 2 cards");
    expect(text).toContain("The oldest has waited");
    expect(text).toContain('Answer "gap ');
  });

  test("a step inside the hour does nothing", () => {
    const w = world();
    w.need("A-1", "spend", "model-bill");
    w.step();
    w.need("B-1", "spend", "model-bill");
    w.clock.advance(HOUR / 2);
    expect(w.step()).toEqual([]);
    expect(w.gaps()).toHaveLength(0);
  });
});

describe("a request under a reported gap", () => {
  test("a credential request is stored and counted but is not raised; a human-action request is", async () => {
    const w = world();
    for (const [kind, resource] of [
      ["credential", "key"],
      ["human-action", "comment"],
    ]) {
      w.need("A-1", kind, resource);
      w.need("B-1", kind, resource);
    }
    w.step();
    const third = w.need("C-1", "credential", "key");
    const fourth = w.need("D-1", "human-action", "comment");
    const unmet = unmetOwnerNeeds(w.store);
    const cred = unmet.find((n) => n.id === third);
    const human = unmet.find((n) => n.id === fourth);
    if (cred === undefined || human === undefined) throw new Error("not stored");
    expect(suppressedNeed(w.store, cred)).toBe(true);
    expect(suppressedNeed(w.store, human)).toBe(false);
    w.hourly();
    expect(w.gaps().find((g) => g.cause_kind === "credential")?.cards).toContain("C-1");
    expect(w.toOwner().every((m) => !m.text.includes("C-1"))).toBe(true);
    // The reminder to the EM lists open owner requests; no line names a suppressed need.
    insertOpen(w.store, {
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "em",
      cwd: "/w",
      status: "running",
      started_at: T0,
    });
    // The human-action request reaches the owner as an open ask, so the reminder lists it.
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "eng",
      to: "owner",
      text: "free text of D-1",
    });
    w.clock.advance(24 * HOUR);
    const reminder = remindEmOfOwnerRequests(w.store, config, w.clock.now());
    expect(reminder).not.toBeNull();
    const text = w.store.messagesOf(["em"]).find((m) => m.id === reminder)?.text ?? "";
    expect(text).toContain("free text of D-1");
    expect(text).not.toContain("free text of C-1");
  });
});

describe("the daily limit", () => {
  test("5 gaps wait through quiet hours, then go oldest first, 3 a day, and a met one is never sent", () => {
    const w = world(Date.UTC(2026, 11, 8, 23, 0));
    const ids: number[][] = [];
    for (const r of ["g1", "g2", "g3", "g4", "g5"]) {
      ids.push([w.need(`A-${r}`, "credential", r), w.need(`B-${r}`, "credential", r)]);
      w.clock.advance(1000);
    }
    w.clock.advance(HOUR);
    w.step();
    expect(w.toOwner()).toHaveLength(0);
    expect(w.gaps().every((g) => g.waiting_at !== null)).toBe(true);
    // 10:00 the next morning.
    w.clock.advance(11 * HOUR - 1000 * 5);
    w.step();
    expect(w.toOwner().map((m) => m.text.match(/credential (g\d)/)?.[1])).toEqual([
      "g1",
      "g2",
      "g3",
    ]);
    w.hourly();
    expect(w.toOwner()).toHaveLength(3);
    // Next day: meet both requests of g5, so its waiting report is dropped.
    for (const id of ids[4] ?? []) meetOwnerNeed(w.store, id, "owner");
    w.clock.advance(24 * HOUR);
    w.step();
    expect(w.toOwner().map((m) => m.text.match(/credential (g\d)/)?.[1])).toEqual([
      "g1",
      "g2",
      "g3",
      "g4",
    ]);
    w.clock.advance(48 * HOUR);
    w.step();
    expect(w.toOwner()).toHaveLength(4);
    expect(w.gaps().find((g) => g.resource === "g5")?.waiting_at).toBeNull();
  });
});

describe("did the fix work", () => {
  /** A reported gap of 2 cards that the owner approved, with a fix card stored. */
  function approved(start = T0) {
    const w = world(start);
    const n1 = w.need("A-1", "credential", "key");
    w.need("B-1", "credential", "key");
    w.step();
    const gap = w.gaps()[0];
    if (gap === undefined) throw new Error("no gap");
    const approve = (): number => {
      const g = w.gaps()[0];
      if (g === undefined) throw new Error("no gap");
      const answer = w.store.addGapChange(g.id, "answer", "owner", {
        answer: "approve",
        reason: "",
      });
      w.store.saveGap({ ...g, state: "approved" });
      w.store.addMessage({
        kind: "session-tell",
        type: "message",
        from: "tick",
        to: "em",
        text: `approved gap ${g.id}`,
      });
      w.clock.advance(1);
      return answer;
    };
    const fixCard = (approval: number, card: string) => {
      w.store.addGapChange(gap.id, "fix-card", "em", { approval, card });
    };
    const finish = (card: string) =>
      w.store.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse(card),
        title: "t",
        state_id: "s",
        state_name: "Done",
        url: "",
        refreshed_at: w.clock.now(),
      });
    return { w, n1, approve, fixCard, finish, gap };
  }

  test("fix-landed when the fix card is done, then fixed after a met request", () => {
    const { w, n1, approve, fixCard, finish } = approved();
    const first = approve();
    w.hourly();
    w.hourly();
    expect(w.toEm()).toHaveLength(1);
    fixCard(first, "F-1");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("approved");
    finish("F-1");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fix-landed");
    w.clock.advance(1000);
    meetOwnerNeed(w.store, n1, "owner");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fixed");
    expect(w.store.gapChanges().map((c) => c.detail.result ?? c.change)).toEqual([
      "report",
      "answer",
      "fix-card",
      "fix-landed",
      "fixed",
    ]);
  });

  test("reopened, with one owner message, after 48 hours with no result", () => {
    const { w, approve, fixCard, finish } = approved();
    fixCard(approve(), "F-1");
    finish("F-1");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fix-landed");
    w.clock.advance(46 * HOUR);
    w.step();
    expect(w.gaps()[0]?.state).toBe("fix-landed");
    w.hourly();
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("reopened");
    const texts = w.toOwner().map((m) => m.text);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("The fix did not work");
  });

  test("a result between the completion and the step that sees it counts; one before the fix card was last seen open does not", () => {
    const { w, n1, approve, fixCard, finish } = approved();
    fixCard(approve(), "F-1");
    w.hourly();
    w.clock.advance(HOUR);
    meetOwnerNeed(w.store, n1, "owner");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("approved");
    w.clock.advance(10 * 60_000);
    finish("F-1");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fix-landed");
    const since = w.gaps()[0]?.landed_at ?? 0;
    expect(since).toBeGreaterThan(0);
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fix-landed");
  });

  test("a result after the last step that saw the fix card open counts once the card is Done", () => {
    const { w, n1, approve, fixCard, finish } = approved();
    fixCard(approve(), "F-1");
    w.hourly();
    w.clock.advance(10 * 60_000);
    meetOwnerNeed(w.store, n1, "owner");
    w.clock.advance(10 * 60_000);
    finish("F-1");
    w.hourly();
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fixed");
  });

  test("a reopened gap that doubles after its reopening report is reported again", () => {
    const { w, approve, fixCard, finish } = approved();
    fixCard(approve(), "F-1");
    finish("F-1");
    w.hourly();
    w.clock.advance(49 * HOUR);
    w.hourly();
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("reopened");
    expect(w.toOwner()).toHaveLength(2);
    w.need("C-1", "credential", "key");
    w.hourly();
    expect(w.toOwner()).toHaveLength(2);
    w.need("D-1", "credential", "key");
    w.hourly();
    expect(w.toOwner()).toHaveLength(3);
  });

  test("a fix card that was Done before the approval does not land the fix", () => {
    const { w, n1, approve, fixCard, finish } = approved();
    finish("F-1");
    w.clock.advance(1000);
    meetOwnerNeed(w.store, n1, "owner");
    w.clock.advance(1000);
    fixCard(approve(), "F-1");
    w.hourly();
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("approved");
  });

  test("a request met after the fix card is Done but before the cache refreshes still verifies the fix", () => {
    const { w, n1, approve, fixCard, finish } = approved();
    fixCard(approve(), "F-1");
    finish("F-1");
    w.store.appendEvent("card.moved", { card: "F-1", state: "done", connection: "c" });
    w.clock.advance(1000);
    meetOwnerNeed(w.store, n1, "owner");
    w.clock.advance(1000);
    // A later read of the card moves the cached time past the met request.
    finish("F-1");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fixed");
  });

  test("a post-fix PASS that a FAIL on a later commit supersedes before the run still verifies the fix", () => {
    const { w, approve, fixCard, finish } = approved();
    fixCard(approve(), "F-1");
    finish("F-1");
    w.clock.advance(1000);
    w.verdict("A-1", "PASS");
    w.clock.advance(1000);
    w.verdict("A-1", "FAIL");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fixed");
  });

  test("a reopening that fell to one blocker is reported when it returns to 2, outside quiet hours", () => {
    const { w, approve, fixCard, finish } = approved();
    fixCard(approve(), "F-1");
    finish("F-1");
    w.hourly();
    expect(w.gaps()[0]?.state).toBe("fix-landed");
    // 23:00: the cause comes back on 2 new cards, inside quiet hours.
    w.clock.advance(11 * HOUR);
    w.need("C-1", "credential", "key");
    w.need("D-1", "credential", "key");
    w.step();
    expect(w.gaps()[0]?.state).toBe("reopened");
    expect(w.toOwner()).toHaveLength(1);
    // Three cards are met: one blocker is left, so the waiting report is dropped.
    for (const n of unmetOwnerNeeds(w.store))
      if (n.card !== "B-1") meetOwnerNeed(w.store, n.id, "owner");
    w.hourly();
    expect(w.gaps()[0]?.waiting_at).toBeNull();
    w.need("E-1", "credential", "key");
    w.clock.advance(10 * HOUR);
    w.step();
    const texts = w.toOwner().map((m) => m.text);
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain("The fix did not work");
  });

  test("a doubling report queued in quiet hours is not sent when the count falls below double", () => {
    const w = world();
    w.need("A-1", "credential", "key");
    const b = w.need("B-1", "credential", "key");
    w.step();
    expect(w.toOwner()).toHaveLength(1);
    w.clock.advance(13 * HOUR);
    w.need("C-1", "credential", "key");
    w.need("D-1", "credential", "key");
    w.step();
    expect(w.gaps()[0]?.waiting_at).not.toBeNull();
    meetOwnerNeed(w.store, b, "owner");
    w.hourly();
    expect(w.gaps()[0]?.waiting_at).toBeNull();
    w.clock.advance(10 * HOUR);
    w.step();
    expect(w.toOwner()).toHaveLength(1);
  });

  test("a cannot-judge cause keeps the project of its verdict after the verifier sessions are gone", () => {
    const w = world();
    w.verdict("A-1", "CANNOT_JUDGE", { ...CRED("key"), project: "p" }, false);
    w.need("B-1", "credential", "key");
    w.step();
    expect(w.gaps().map((g) => [g.project, g.cards])).toEqual([["p", ["B-1", "A-1"]]]);
  });

  test("a failed digest message does not name an overdue approval", () => {
    const { w, approve } = approved();
    approve();
    insertOpen(w.store, {
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "em",
      cwd: "/w",
      status: "running",
      started_at: T0,
    });
    w.clock.advance(25 * HOUR);
    w.raw.run(
      "CREATE TRIGGER no_digest BEFORE INSERT ON messages WHEN NEW.to_addr = 'em' AND NEW.text LIKE 'digest%' OR NEW.text LIKE '%no fix card%' BEGIN SELECT RAISE(ABORT, 'no message'); END",
    );
    expect(() => requestEmDigest(w.store, config, w.clock.now(), {})).toThrow();
    expect(w.store.eventsOfKind("gap.digest-named")).toHaveLength(0);
    w.raw.run("DROP TRIGGER no_digest");
    const id = requestEmDigest(w.store, config, w.clock.now(), {});
    expect(w.store.messagesOf(["em"]).find((m) => m.id === id)?.text).toContain("no fix card");
  });

  test("an approved gap with no fix card after 24 hours is named once in the EM digest", () => {
    const { w, approve } = approved();
    approve();
    insertOpen(w.store, {
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: "em",
      cwd: "/w",
      status: "running",
      started_at: T0,
    });
    w.clock.advance(25 * HOUR);
    const first = requestEmDigest(w.store, config, w.clock.now(), {});
    const text = w.store.messagesOf(["em"]).find((m) => m.id === first)?.text ?? "";
    expect(text).toContain("Gap 1");
    expect(text).toContain("no fix card");
    w.clock.advance(25 * HOUR);
    const second = requestEmDigest(w.store, config, w.clock.now(), {});
    const next = w.store.messagesOf(["em"]).find((m) => m.id === second)?.text ?? "";
    expect(next).not.toContain("no fix card");
  });
});
