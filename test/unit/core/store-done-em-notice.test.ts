import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, type OutcomeRequest, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const S1 = "11111111-1111-4111-8111-111111111111";

function world() {
  const path = join(tempDir(), "devd.db");
  const res = Store.open(path, new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  const store = res.value;
  const s: NewSession = {
    session_id: S1,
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
  };
  store.insertSession(s);
  store.appendEvent("card.landed", { card: "A-1", connection: "c" });
  return Object.assign(store, { dbPath: path });
}

const req = (over: Partial<OutcomeRequest> = {}): OutcomeRequest => ({
  outcome_id: "o-1",
  card: "A-1",
  session_id: S1,
  attempt: 0,
  form: "done",
  data: { card: "A-1", session: S1, summary: "all done" },
  reason: "done",
  ...over,
});

const notified = (s: Store) => s.cardEvents("A-1").filter((e) => e.kind === "card.em-notified");
const emTells = (s: Store) => s.messagesOf(["em"]).filter((m) => m.from_addr === "owner");
const doneEvents = (s: Store) => s.cardEvents("A-1").filter((e) => e.kind === "card.done");

/** Asserts the method exists, so a build without it fails by assertion. */
const ready = (s: Store) => expect(typeof s.emNotified).toBe("function");

describe("the EM notice of a done outcome", () => {
  test("done writes card.done, then card.em-notified, and one tell", () => {
    const s = world();
    ready(s);
    s.recordOutcome(req());
    const kinds = s.cardEvents("A-1").map((e) => e.kind);
    expect(kinds.indexOf("card.done")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("card.em-notified")).toBeGreaterThan(kinds.indexOf("card.done"));
    expect(notified(s)[0]?.data.connection).toBe("c");
    expect(emTells(s)).toHaveLength(1);
  });

  test("blocked writes neither the event nor the tell", () => {
    const s = world();
    ready(s);
    s.recordOutcome(
      req({ form: "blocked", reason: "blocked", data: { card: "A-1", session: S1 } }),
    );
    expect(notified(s)).toHaveLength(0);
    expect(emTells(s)).toHaveLength(0);
  });

  test("a repeat of the outcome sends no second tell", () => {
    const s = world();
    ready(s);
    s.recordOutcome(req());
    expect(s.recordOutcome(req()).repeated).toBe(true);
    expect(emTells(s)).toHaveLength(1);
    expect(notified(s)).toHaveLength(1);
  });

  test("a card that has the event first gets no tell from the done path", () => {
    const s = world();
    ready(s);
    s.appendEvent("card.em-notified", { card: "A-1", connection: "c" });
    s.recordOutcome(req());
    expect(notified(s)).toHaveLength(1);
    expect(emTells(s)).toHaveLength(0);
  });

  test("a card with no known connection still gets its notice", () => {
    const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
    if (!res.ok) throw new Error(res.error.kind);
    const s = res.value;
    ready(s);
    expect(s.sendEmNotice("A-1")).toBe(true);
    expect(s.sendEmNotice("A-1")).toBe(false);
    expect(notified(s)).toHaveLength(1);
    expect(emTells(s)).toHaveLength(1);
  });

  test("an event that names another connection still stops a second tell", () => {
    const s = world();
    ready(s);
    s.appendEvent("card.em-notified", { card: "A-1", connection: "other" });
    s.recordOutcome(req());
    expect(notified(s)).toHaveLength(1);
    expect(emTells(s)).toHaveLength(0);
  });
});

describe("a failure inside the notice", () => {
  /** Makes the insert of the outcome row fail, through a second connection. */
  const failOutcomeInsert = (path: string) => {
    const db = new Database(path);
    db.run(
      "CREATE TRIGGER inject BEFORE INSERT ON outcomes BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    db.close();
  };
  const dropInjection = (path: string) => {
    const db = new Database(path);
    db.run("DROP TRIGGER inject");
    db.close();
  };
  const cases: [string, "event" | "outcome-row"][] = [
    ["after the tell, before the event", "event"],
    ["after both notice writes, before the outcome row", "outcome-row"],
  ];
  test.each(cases)("%s leaves nothing, and a retry gives one of each", (_n, where) => {
    const s = world();
    ready(s);
    const realAppend = s.appendEvent.bind(s);
    const spy =
      where === "outcome-row"
        ? null
        : spyOn(s, "appendEvent").mockImplementation((kind, data) => {
            if (kind === "card.em-notified") throw new Error("injected");
            return realAppend(kind, data);
          });
    if (where === "outcome-row") failOutcomeInsert(s.dbPath);
    expect(() => s.recordOutcome(req())).toThrow("injected");
    spy?.mockRestore();
    if (where === "outcome-row") dropInjection(s.dbPath);
    expect(doneEvents(s)).toHaveLength(0);
    expect(notified(s)).toHaveLength(0);
    expect(emTells(s)).toHaveLength(0);
    s.recordOutcome(req());
    expect(doneEvents(s)).toHaveLength(1);
    expect(notified(s)).toHaveLength(1);
    expect(emTells(s)).toHaveLength(1);
  });
});
