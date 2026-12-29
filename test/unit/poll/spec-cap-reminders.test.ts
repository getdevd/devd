import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { specCapReminders } from "../../../src/poll/spec-cap-reminders.ts";
import { tempDir } from "../../helpers/tmp.ts";

function setup() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "db.sqlite"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  function notice(card: string) {
    const id = store.addMessage({
      kind: "session-tell",
      type: "message",
      from: "tl:p",
      to: "em",
      text: "private finding",
    });
    store.appendEvent("spec.cap-noticed", { card, message: id, to: "em" });
    return id;
  }
  return { clock, store, notice };
}

describe("specification cap reminders", () => {
  test("uses per-notice boundaries, preserves owner asks, and omits findings", () => {
    const { clock, store, notice } = setup();
    try {
      const first = notice("A-1");
      const second = notice("A-2");
      clock.advance(599_999);
      expect(specCapReminders(store, clock)).toEqual([]);
      clock.advance(1);
      const ids = specCapReminders(store, clock);
      expect(ids).toHaveLength(1);
      expect(store.getMessage(ids[0] ?? 0)?.text).not.toContain("private finding");
      expect(specCapReminders(store, clock)).toEqual([]);
      store.appendEvent("spec.decision", { card: "A-1", notice: first, choice: "owner" });
      const ownerAsk = store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "em",
        to: "owner",
        text: "owner decision",
      });
      clock.advance(1_799_999);
      expect(specCapReminders(store, clock)).toEqual([]);
      clock.advance(1);
      expect(specCapReminders(store, clock)).toHaveLength(1);
      expect(store.getMessage(ownerAsk)?.acked_at).toBeNull();
      store.appendEvent("spec.decision", { card: "A-2", notice: second, choice: "scope" });
      clock.advance(1_800_000);
      expect(specCapReminders(store, clock)).toEqual([]);
    } finally {
      store.close();
    }
  });
  test("rolls back the entire digest and all cadence markers, then retries", () => {
    const { clock, store, notice } = setup();
    notice("A-1");
    const second = notice("A-2");
    let markersBeforeFailure = 0;
    const original = store.appendEvent.bind(store);
    store.appendEvent = (kind, data) => {
      if (kind === "spec.cap-reminded" && data.notice === second) {
        markersBeforeFailure = store.eventsOfKind("spec.cap-reminded").length;
        throw new Error("synthetic failure");
      }
      return original(kind, data);
    };
    try {
      clock.advance(600_000);
      expect(specCapReminders(store, clock)).toHaveLength(0);
      expect(markersBeforeFailure).toBe(1);
      expect(store.eventsOfKind("spec.cap-reminded")).toHaveLength(0);
      expect(store.messagesOf(["em"]).filter((m) => m.from_addr === "poll")).toHaveLength(0);
      store.appendEvent = original;
      expect(specCapReminders(store, clock)).toHaveLength(1);
      expect(store.eventsOfKind("spec.cap-reminded")).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  test("replays decisions if the checkpoint transaction rolls back", () => {
    const { store, notice } = setup();
    try {
      const id = notice("A-1");
      store.appendEvent("spec.decision", { card: "A-1", notice: id });
      expect(() =>
        store.atomicallyNow(() => {
          expect(store.specDecisionKeys().has(JSON.stringify(["A-1", id]))).toBe(true);
          throw new Error("crash before commit");
        }),
      ).toThrow();
      expect(
        store.atomicallyNow(() => store.specDecisionKeys()).has(JSON.stringify(["A-1", id])),
      ).toBe(true);
      const later = notice("A-2");
      store.appendEvent("spec.decision", { card: "A-2", notice: later });
      const keys = store.atomicallyNow(() => store.specDecisionKeys());
      expect(keys.has(JSON.stringify(["A-1", id]))).toBe(true);
      expect(keys.has(JSON.stringify(["A-2", later]))).toBe(true);
    } finally {
      store.close();
    }
  });

  test("the index migration accepts an existing malformed event", () => {
    const path = join(tempDir(), "old.sqlite");
    const clock = new FakeClock(1_000);
    const first = Store.open(path, clock);
    if (!first.ok) throw new Error(first.error.kind);
    first.value.close();
    const db = new Database(path);
    const legacyHolds = MIGRATIONS.find((migration) => migration.version === 51);
    if (!legacyHolds) throw new Error("missing schema 51 migration");
    db.run(legacyHolds.sql);
    db.run(
      "DROP INDEX events_by_card; DROP INDEX events_by_session; DROP INDEX events_by_kind; DROP INDEX events_pointer_message; DROP TABLE spec_decision_cursor; DROP TABLE spec_decision_lookup; PRAGMA user_version = 68",
    );
    db.run(
      "ALTER TABLE sessions DROP COLUMN repo_key; ALTER TABLE sessions DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN clone_root; ALTER TABLE worktrees DROP COLUMN retained",
    );
    db.query("INSERT INTO events (at, kind, data) VALUES (1, 'other', '{')").run();
    db.close();
    const reopened = Store.open(path, clock);
    expect(reopened.ok).toBe(true);
    if (reopened.ok) reopened.value.close();
  });

  test("ignores malformed and missing notice references", () => {
    const { clock, store } = setup();
    try {
      store.appendEvent("spec.cap-noticed", { card: "A-1", message: "bad" });
      store.appendEvent("spec.cap-noticed", { card: "A-2", message: 999999 });
      store.appendEvent("spec.cap-noticed", { message: 1 });
      clock.advance(600_000);
      expect(specCapReminders(store, clock)).toEqual([]);
      expect(store.eventsOfKind("spec.cap-reminded")).toEqual([]);
    } finally {
      store.close();
    }
  });
});
