import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { lastingTempDir, tempDir } from "../../helpers/tmp.ts";

const DAY = 24 * 60 * 60 * 1000;

// A migrated database, copied for each test so none of them runs the migrations again.
let template: string | null = null;

function templatePath(): string {
  if (template !== null) return template;
  const path = join(
    lastingTempDir("devd-test-", () => {
      template = null;
    }),
    "template.db",
  );
  const res = Store.open(path, new FakeClock(0));
  if (!res.ok) throw new Error(res.error.kind);
  res.value.close();
  template = path;
  return path;
}

function open(clock = new FakeClock(5_000), path = join(tempDir(), "d.db")) {
  copyFileSync(templatePath(), path);
  const res = Store.open(path, clock);
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

function done(s: Store, card: string, kind = "card.done") {
  s.appendEvent(kind, { card, session: "s" });
}

describe("followupsToTell", () => {
  test("returns an open follow-up only when its card has a completion event", () => {
    const s = open();
    const a = s.addFollowup("c1", "A-1", "one");
    const b = s.addFollowup("c1", "A-2", "two");
    const c = s.addFollowup("c1", "A-3", "three");
    s.addFollowup("c1", "A-4", "four");
    s.appendEvent("session.exit", { card: "A-4", session: "s" });
    done(s, "A-1");
    done(s, "A-2", "card.blocked");
    done(s, "A-3");
    expect(s.followupsToTell("c1").map((r) => r.id)).toEqual([a, b, c]);
    s.close();
  });

  test("skips filing, filed and dropped rows", () => {
    const s = open();
    const filing = s.addFollowup("c1", "A-1", "filing");
    const filed = s.addFollowup("c1", "A-1", "filed");
    const dropped = s.addFollowup("c1", "A-1", "dropped");
    const open1 = s.addFollowup("c1", "A-1", "open");
    done(s, "A-1");
    const claim = s.claimFollowup("c1", filing, false);
    expect(claim.ok).toBe(true);
    const claim2 = s.claimFollowup("c1", filed, false);
    if (!claim2.ok) throw new Error("claim");
    s.finishFiling("c1", filed, claim2.token, "B-1");
    s.dropFollowup("c1", dropped, "no");
    expect(s.followupsToTell("c1").map((r) => r.id)).toEqual([open1]);
    s.close();
  });

  test("skips a row that has a tell row, and another connection's rows", () => {
    const s = open();
    const a = s.addFollowup("c1", "A-1", "one");
    const b = s.addFollowup("c1", "A-1", "two");
    s.addFollowup("c2", "A-1", "other");
    done(s, "A-1");
    expect(s.recordFollowupTell("p1", a, "x")).toBe(true);
    expect(s.followupsToTell("c1").map((r) => r.id)).toEqual([b]);
    s.close();
  });
});

describe("recordFollowupTell", () => {
  test("stores one message and one row; a second call stores nothing", () => {
    const s = open();
    const id = s.addFollowup("c1", "A-1", "one");
    expect(s.recordFollowupTell("p1", id, "tell")).toBe(true);
    expect(s.recordFollowupTell("p1", id, "tell again")).toBe(false);
    expect(s.messagesOf(["tl:p1"]).map((m) => [m.type, m.from_addr, m.text])).toEqual([
      ["message", "poll", "tell"],
    ]);
    s.close();
  });

  test("a follow-up dropped before the call gives false and no message", () => {
    const s = open();
    const id = s.addFollowup("c1", "A-1", "one");
    s.dropFollowup("c1", id, "no");
    expect(s.recordFollowupTell("p1", id, "tell")).toBe(false);
    expect(s.messagesOf(["tl:p1"])).toEqual([]);
    s.close();
  });

  test("a failure after the message is stored rolls the message back", () => {
    const path = join(tempDir(), "d.db");
    const s = open(new FakeClock(5_000), path);
    const id = s.addFollowup("c1", "A-1", "one");
    done(s, "A-1");
    const db = new Database(path);
    db.run(
      "CREATE TRIGGER no_row BEFORE INSERT ON followup_tells BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    db.close();
    expect(() => s.recordFollowupTell("p1", id, "x")).toThrow("refused");
    expect(s.messagesOf(["tl:p1"])).toEqual([]);
    expect(s.followupsToTell("c1").map((r) => r.id)).toEqual([id]);
    s.close();
  });

  test("a throwing addMessage leaves no row and no message", () => {
    const s = open();
    const id = s.addFollowup("c1", "A-1", "one");
    done(s, "A-1");
    const add = s.addMessage.bind(s);
    s.addMessage = () => {
      throw new Error("disk full");
    };
    expect(() => s.recordFollowupTell("p1", id, "x")).toThrow("disk full");
    s.addMessage = add;
    expect(s.messagesOf(["tl:p1"])).toEqual([]);
    expect(s.followupsToTell("c1").map((r) => r.id)).toEqual([id]);
    s.close();
  });
});

describe("the owner tell", () => {
  test("is due at exactly 24 hours after the tell, and once", () => {
    const clock = new FakeClock(1_000);
    const s = open(clock);
    const id = s.addFollowup("c1", "A-1", "one");
    s.recordFollowupTell("p1", id, "tell");
    clock.advance(DAY - 1);
    expect(s.followupsDueForOwner("c1", DAY)).toEqual([]);
    clock.advance(1);
    expect(s.followupsDueForOwner("c1", DAY).map((r) => r.id)).toEqual([id]);
    expect(s.followupsDueForOwner("c2", DAY)).toEqual([]);
    expect(s.recordFollowupOwnerTell("p1", id, "owner")).toBe(true);
    expect(s.recordFollowupOwnerTell("p1", id, "owner again")).toBe(false);
    expect(s.followupsDueForOwner("c1", DAY)).toEqual([]);
    expect(s.messagesOf(["em"]).map((m) => [m.from_addr, m.text])).toEqual([["poll", "owner"]]);
    s.close();
  });

  test("a failure after the owner message is stored rolls the message back", () => {
    const path = join(tempDir(), "d.db");
    const clock = new FakeClock(1_000);
    const s = open(clock, path);
    const id = s.addFollowup("c1", "A-1", "one");
    s.recordFollowupTell("p1", id, "tell");
    clock.advance(DAY);
    const db = new Database(path);
    db.run(
      "CREATE TRIGGER no_mark BEFORE UPDATE ON followup_tells BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    db.close();
    expect(() => s.recordFollowupOwnerTell("p1", id, "o")).toThrow("refused");
    expect(s.messagesOf(["em"])).toEqual([]);
    expect(s.followupsDueForOwner("c1", DAY).map((r) => r.id)).toEqual([id]);
    s.close();
  });

  test("a follow-up dropped, filing or filed before the mark gets no owner message", () => {
    const clock = new FakeClock(1_000);
    const s = open(clock);
    const dropped = s.addFollowup("c1", "A-1", "dropped");
    const filing = s.addFollowup("c1", "A-1", "filing");
    const filed = s.addFollowup("c1", "A-1", "filed");
    for (const id of [dropped, filing, filed]) s.recordFollowupTell("p1", id, "t");
    s.dropFollowup("c1", dropped, "no");
    s.claimFollowup("c1", filing, false);
    const claim = s.claimFollowup("c1", filed, false);
    if (!claim.ok) throw new Error("claim");
    s.finishFiling("c1", filed, claim.token, "B-1");
    clock.advance(DAY);
    expect(s.followupsDueForOwner("c1", DAY)).toEqual([]);
    for (const id of [dropped, filing, filed]) {
      expect(s.recordFollowupOwnerTell("p1", id, "o")).toBe(false);
    }
    expect(s.messagesOf(["em"])).toEqual([]);
    s.close();
  });

  test("an acked tech-lead tell is not due and gets no owner message, on every poll", () => {
    const clock = new FakeClock(1_000);
    const s = open(clock);
    const id = s.addFollowup("c1", "A-1", "one");
    s.recordFollowupTell("p1", id, "tell");
    const [tellMsg] = s.messagesOf(["tl:p1"]);
    if (tellMsg === undefined) throw new Error("tell");
    clock.advance(DAY);
    expect(s.followupsDueForOwner("c1", DAY).map((r) => r.id)).toEqual([id]);
    s.ackMessages([tellMsg.id], ["tl:p1"]);
    expect(s.followupsDueForOwner("c1", DAY)).toEqual([]);
    expect(s.recordFollowupOwnerTell("p1", id, "owner")).toBe(false);
    clock.advance(3 * DAY);
    expect(s.followupsDueForOwner("c1", DAY)).toEqual([]);
    expect(s.recordFollowupOwnerTell("p1", id, "owner")).toBe(false);
    expect(s.messagesOf(["em"])).toEqual([]);
    s.close();
  });

  test("an unacked tell 24 hours old tells the owner once", () => {
    const clock = new FakeClock(1_000);
    const s = open(clock);
    const id = s.addFollowup("c1", "A-1", "one");
    s.recordFollowupTell("p1", id, "tell");
    clock.advance(DAY);
    expect(s.recordFollowupOwnerTell("p1", id, "owner")).toBe(true);
    clock.advance(DAY);
    expect(s.followupsDueForOwner("c1", DAY)).toEqual([]);
    expect(s.recordFollowupOwnerTell("p1", id, "owner")).toBe(false);
    expect(s.messagesOf(["em"])).toHaveLength(1);
    s.close();
  });
});
