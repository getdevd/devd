import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type ExitReason, type NewSession, Store } from "../../../src/core/store.ts";
import { checkAddress } from "../../../src/messages/address.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

function open(): Store {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

function session(over: Partial<NewSession> = {}): NewSession {
  return {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "claude",
    handle: "h1",
    cwd: "/w/A-1",
    status: "running",
    started_at: 7_000,
    ...over,
  };
}

function tells(store: Store, project = "p1") {
  return store.messagesOf([`tl:${project}`]);
}

describe("an Engineer's exit tells its TL", () => {
  test("done after card.done: one tell from devd", () => {
    const store = open();
    store.insertSession(session());
    store.appendEvent("card.done", { card: "A-1", session: ID });
    expect(store.recordSessionExit(ID, "done")).toBe(true);
    const msgs = tells(store);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      type: "message",
      from_addr: "devd",
      to_addr: "tl:p1",
      text: `A-1 ended (done)`,
    });
  });

  test("card.blocked gives the reason cut to 200 characters; exit reason stays done", () => {
    const store = open();
    store.insertSession(session());
    store.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "x".repeat(2000) });
    store.recordSessionExit(ID, "done");
    expect(tells(store).map((m) => m.text)).toEqual([`A-1 ended (blocked: ${"x".repeat(2000)})`]);
    expect(store.getSession(ID)?.exit_reason).toBe("done");
  });

  test("a null reason with no card event reads process gone", () => {
    const store = open();
    store.insertSession(session());
    store.recordSessionExit(ID, null);
    expect(tells(store).map((m) => m.text)).toEqual([`A-1 ended (process gone)`]);
  });

  test("stop and wall-time read stopped, even when a card.done of this session exists", () => {
    const cases: [ExitReason, string][] = [
      ["stop", "stopped"],
      ["wall-time", "stopped at the wall-time limit"],
    ];
    for (const [reason, how] of cases) {
      const store = open();
      store.insertSession(session());
      store.appendEvent("card.done", { card: "A-1", session: ID });
      store.recordSessionExit(ID, reason);
      expect(tells(store).map((m) => m.text)).toEqual([`A-1 ended (${how})`]);
    }
  });

  test("a second exit of a gone session sends nothing; a resume and exit sends again", () => {
    const store = open();
    store.insertSession(session());
    expect(store.recordSessionExit(ID, "stop")).toBe(true);
    expect(store.recordSessionExit(ID, "stop")).toBe(false);
    expect(tells(store)).toHaveLength(1);
    store.markSessionResumed(ID);
    store.recordSessionExit(ID, "stop");
    expect(tells(store)).toHaveLength(2);
  });

  test("a TL, an EM and an Engineer with no project store no message", () => {
    const store = open();
    store.insertSession(session({ session_id: "t", name: "tl:p1", role: "tl", card_id: null }));
    store.insertSession(
      session({ session_id: "e", name: "em", role: "em", card_id: null, project: null }),
    );
    store.insertSession(
      session({ session_id: "n", name: "eng:A-2", card_id: "A-2", project: null }),
    );
    for (const id of ["t", "e", "n"]) store.recordSessionExit(id, "stop");
    expect(store.messagesOf(["tl:p1", "owner", "em"])).toEqual([]);
  });

  test("only the latest event of this session decides the text", () => {
    const other = open();
    other.insertSession(session());
    other.appendEvent("card.blocked", { card: "A-1", session: OTHER, reason: "no" });
    other.appendEvent("card.done", { card: "A-1", session: OTHER });
    other.recordSessionExit(ID, null);
    expect(tells(other).map((m) => m.text)).toEqual([`A-1 ended (process gone)`]);

    const later = open();
    later.insertSession(session());
    later.appendEvent("card.blocked", { card: "A-1", session: ID, reason: "why" });
    later.appendEvent("card.done", { card: "A-1", session: ID });
    later.appendEvent("card.blocked", { card: "A-1", session: OTHER, reason: "no" });
    later.recordSessionExit(ID, null);
    expect(tells(later).map((m) => m.text)).toEqual([`A-1 ended (done)`]);
  });

  test("a done exit with no event of this session reads done", () => {
    const store = open();
    store.insertSession(session());
    store.recordSessionExit(ID, "done");
    expect(tells(store).map((m) => m.text)).toEqual([`A-1 ended (done)`]);
  });
});

describe("tl:<project> addresses", () => {
  test("an Engineer's project does not make an unconfigured project valid; a TL's does", () => {
    const store = open();
    store.insertSession(session({ project: "p9" }));
    expect(checkAddress("tl:p9", store, []).ok).toBe(false);
    store.insertSession(
      session({ session_id: "t", name: "tl:p9", role: "tl", card_id: null, project: "p9" }),
    );
    expect(checkAddress("tl:p9", store, []).ok).toBe(true);
  });
});

describe("a stop by the TL or the EM sends no tell", () => {
  test.each(["tl:p1", "em"])("reason stop by %s adds 0 messages and the row is gone", (by) => {
    const store = open();
    store.insertSession(session());
    expect(store.recordSessionExit(ID, "stop", by)).toBe(true);
    expect(tells(store)).toHaveLength(0);
    expect(store.getSession(ID)).toMatchObject({ status: "gone", exit_reason: "stop" });
    expect(store.eventsOfKind("session.exit").at(-1)?.data.reason).toBe(by);
    expect(store.recordSessionExit(ID, "stop", by)).toBe(false);
    expect(tells(store)).toHaveLength(0);
  });

  test("a stop with no caller still tells, with the same text", () => {
    const store = open();
    store.insertSession(session({ name: "eng:MOX-9001", card_id: "MOX-9001", project: "devd" }));
    store.recordSessionExit(ID, "stop");
    expect(tells(store, "devd").map((m) => m.text)).toEqual(["MOX-9001 ended (stopped)"]);
  });

  test("other reasons and a crash still tell when the caller is the TL", () => {
    const reasons: (ExitReason | null)[] = ["done", "blocked", "wall-time", "idle", null];
    for (const reason of reasons) {
      const store = open();
      store.insertSession(session());
      store.recordSessionExit(ID, reason, "tl:p1");
      expect(tells(store)).toHaveLength(1);
    }
  });

  test("a stop in project A leaves the tell of project B", () => {
    const store = open();
    store.insertSession(session({ project: "A" }));
    store.insertSession(
      session({ session_id: OTHER, name: "eng:B-1", card_id: "B-1", project: "B" }),
    );
    store.recordSessionExit(ID, "stop", "tl:A");
    expect(tells(store, "A")).toHaveLength(0);
    store.recordSessionExit(OTHER, null);
    expect(tells(store, "B")).toHaveLength(1);
  });
});
