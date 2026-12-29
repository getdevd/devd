/** The code that sends a message sets its urgency: decision changes, session ends and the old rows. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { sendDecisionChanges } from "../../../src/core/decisions.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

function world() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const session = (id: string, name: string, role: "em" | "tl" | "engineer", project?: string) =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: project ?? null,
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: "running",
      started_at: NOW,
    });
  session("s-em", "em", "em");
  session("s-tl-p", "tl:p", "tl", "p");
  session("s-tl-q", "tl:q", "tl", "q");
  session("s-eng", "eng:A-1", "engineer", "p");
  /** The rows a change made, as `to_addr urgency` pairs. */
  const rows = () =>
    store
      .messagesOf(["em", "tl:p", "tl:q", "eng:A-1", "s-eng"])
      .filter((m) => m.from_addr === "devd" && m.text.startsWith("decision"))
      .map((m) => `${m.to_addr} ${m.urgency}`);
  return { store, clock, session, rows };
}

describe("a decision change", () => {
  test("with no scope makes one low row for the EM and one for each running TL, none for an Engineer", () => {
    const w = world();
    sendDecisionChanges(w.store, [{ op: "added", id: "d-1", text: "shared" }]);
    expect(w.rows().sort()).toEqual(["em low", "tl:p low", "tl:q low"]);
  });

  test("scoped to the TL makes TL rows and no EM row", () => {
    const w = world();
    sendDecisionChanges(w.store, [{ op: "added", id: "d-1", text: "t", scope: "tl" }]);
    expect(w.rows().sort()).toEqual(["tl:p low", "tl:q low"]);
  });

  test("scoped to the EM makes one EM row and no TL row", () => {
    const w = world();
    sendDecisionChanges(w.store, [{ op: "added", id: "d-1", text: "e", scope: "em" }]);
    expect(w.rows()).toEqual(["em low"]);
  });

  test("scoped to an Engineer makes one row for the running Engineer and none for the EM or the TLs", () => {
    const w = world();
    sendDecisionChanges(w.store, [{ op: "added", id: "d-1", text: "g", scope: "engineer" }]);
    expect(w.rows()).toEqual(["eng:A-1 low"]);
  });

  test("the removal of a scoped decision goes only to its scope", () => {
    const w = world();
    sendDecisionChanges(w.store, [
      { op: "removed", id: "d-2", text: "g", reason: "remove", scope: "engineer" },
      { op: "removed", id: "d-3", text: "t", reason: "expired", scope: "tl" },
    ]);
    expect(w.rows().sort()).toEqual(["tl:p low", "tl:q low"]);
  });
});

describe("a session ended message", () => {
  const REASONS: Array<"done" | "blocked" | "idle"> = ["done", "blocked", "idle"];
  for (const reason of REASONS) {
    test(`after an Engineer exit as ${reason} it is low`, () => {
      const w = world();
      w.store.recordSessionExit("s-eng", reason);
      const ended = w.store.messagesOf(["tl:p"]).filter((m) => m.text.startsWith("A-1 ended"));
      expect(ended.map((m) => m.urgency)).toEqual(["low"]);
    });
  }

  test("an exit with no reason is low", () => {
    const w = world();
    w.store.recordSessionExit("s-eng", null);
    const ended = w.store.messagesOf(["tl:p"]).filter((m) => m.text.startsWith("A-1 ended"));
    expect(ended.map((m) => m.urgency)).toEqual(["low"]);
  });
});

describe("a row stored before the urgency column", () => {
  test("reads as high", () => {
    const path = join(tempDir(), "old.db");
    const old = new Database(path);
    old.run("PRAGMA foreign_keys = ON");
    const before = MIGRATIONS.slice(0, -1);
    for (const m of before) {
      old.run(m.sql);
      m.after?.(old, NOW);
    }
    old.run(`PRAGMA user_version = ${before.length}`);
    old
      .query(
        "INSERT INTO messages (type, from_addr, to_addr, text, created_at) VALUES ('message', 'tl:p', 'em', 'old', ?)",
      )
      .run(NOW - 1000);
    old.close();
    const opened = Store.open(path, new FakeClock(NOW));
    if (!opened.ok) throw new Error(opened.error.kind);
    expect(opened.value.getMessage(1)?.urgency).toBe("high");
    expect(opened.value.pendingMessages(["em"]).map((m) => m.urgency)).toEqual(["high"]);
  });
});
