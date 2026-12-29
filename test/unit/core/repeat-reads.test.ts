import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { HQ_MACHINE } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { hasLocalSupervisor, LOCAL_SUPERVISION } from "../../../src/sessions/local-supervisor.ts";
import { tempDir } from "../../helpers/tmp.ts";

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, new FakeClock(1_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, path };
}

let n = 0;
function session(store: Store, over: Partial<Parameters<Store["insertSession"]>[0]>): string {
  n += 1;
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  store.insertSession({
    session_id: id,
    name: `s${n}`,
    role: "engineer",
    card_id: null,
    project: "p",
    machine: HQ_MACHINE,
    runtime: "fake",
    handle: id,
    cwd: "/w",
    status: "gone",
    started_at: 1000 + n,
    ...over,
  });
  return id;
}

describe("supervisor", () => {
  test("a card without a record of an operator run reads no session", () => {
    const { store } = rig();
    const ids: string[] = [];
    for (let i = 0; i < 200; i++) ids.push(session(store, { card_id: `c${i}` }));
    store.appendEvent(LOCAL_SUPERVISION, {
      session: ids[7] ?? "",
      card: "c7",
      project: "p",
    });
    const spy = spyOn(store, "engineerSessionsOfCard");
    const answers = ids.map((_, i) => hasLocalSupervisor(store, "p", `c${i}`));
    expect(answers.filter(Boolean)).toHaveLength(1);
    expect(answers[7]).toBe(true);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    store.appendEvent(LOCAL_SUPERVISION, {
      session: ids[9] ?? "",
      card: "c9",
      project: "p",
    });
    expect(hasLocalSupervisor(store, "p", "c9")).toBe(true);
    session(store, { card_id: "c7" });
    expect(hasLocalSupervisor(store, "p", "c7")).toBe(false);
  });
});

describe("ask", () => {
  test("the query reads the open-ask index and returns the right cards", () => {
    const { store, path } = rig();
    const em = session(store, {
      role: "em",
      card_id: null,
      status: "running",
      name: "em",
    });
    const eng = session(store, { card_id: "x", status: "running" });
    const tl = session(store, {
      role: "tl",
      card_id: null,
      status: "running",
      name: "tl",
    });
    const ask = (to: string, card: string | undefined, from = eng) =>
      store.addMessage({
        kind: "session-ask",
        type: "ask",
        from,
        to,
        text: `${to}${card}${Math.random()}`,
        card_id: card,
      });
    for (let i = 0; i < 2000; i++) store.settleAsk(ask("owner", `old${i}`));
    ask("owner", "a");
    ask("em", "b");
    ask(em, "c");
    ask("tl:p", "d", tl);
    // A session with no card stores an ask with no card.
    ask("owner", undefined, tl);
    const eng2 = session(store, { card_id: "y", status: "running" });
    const replied = ask("owner", "f", eng2);
    store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "owner",
      to: eng2,
      text: "r",
      reply_to: replied,
    });
    // Catch the SQL the store prepares for the read, then ask SQLite for its plan.
    const spy = spyOn(Database.prototype, "query");
    const cards = [...store.cardsWithOpenAsk()].toSorted();
    const select = spy.mock.calls
      .map((c) => c[0])
      .find((sql) => sql.includes("a.card_id FROM messages"));
    expect(select).toBeDefined();
    const db = new Database(path, { readonly: true });
    const plan = JSON.stringify(db.query(`EXPLAIN QUERY PLAN ${select}`).all());
    expect(plan).toContain("messages_open_asks");
    expect(plan).not.toContain("messages_to");
    spy.mockRestore();
    expect(cards).toEqual(["a", "b", "c"]);
  });
});
