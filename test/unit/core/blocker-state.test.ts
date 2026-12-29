/**
 * The stored state of a blocker: its two levels, its holder, its one deadline and its recheck;
 * the one writer; the missed deadline; the end of a card; the recheck `holder-answer`.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import * as needs from "../../../src/core/owner-need.ts";
import { MIGRATIONS, Store } from "../../../src/core/store.ts";
import {
  answerBlocker,
  type BlockerCheck,
  escalateBlocker,
  openBlocker,
} from "../../../src/tick/blocker.ts";
import { blockerPass } from "../../../src/tick/blocker-pass.ts";
import type { TickCtx } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const config: Config = {
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "Doing", in_review: "Checking", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/p", connection: "c" } },
};
const CHECK: BlockerCheck = { kind: "holder-answer" };

function world() {
  const clock = new FakeClock(START);
  const path = join(tempDir(), "d.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const fake = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
    { id: "checking", name: "Checking" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Doing", "one", "text");
  fake.put("A-2", "Doing", "two", "text");
  const { factory } = fakeFactory({ c: fake });
  const spawned: string[][] = [];
  const ctx = loose<TickCtx>({
    config,
    env: { K: "key" },
    tracker: factory,
    store,
    life: { clock },
    unlocked: <T>(body: () => Promise<T>) => body(),
    lockLost: null,
    failed: false,
    tally: { errors: 0, errorEvents: 0 },
    seams: {
      originCheck: async () => "no",
      spawn: async (argv: readonly string[]) => {
        spawned.push([...argv]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  });
  const open = (card = "A-1", cause = "c1") =>
    openBlocker(store, {
      card,
      project: "p",
      cause,
      detail: "d",
      remedy: { kind: "none" },
      check: CHECK,
    }).blocker;
  const get = (id: number) => {
    const b = store.getBlocker(id);
    if (b === null) throw new Error("no blocker");
    return b;
  };
  const pass = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    await blockerPass(ctx);
  };
  return {
    clock,
    store,
    path,
    fake,
    open,
    get,
    pass,
    spawned,
    events: (kind: string) => store.eventsOfKind(kind),
    em: () => store.messagesOf(["em"]).filter((m) => m.message_kind === "blocker-em"),
  };
}

describe("the migration", () => {
  test("a waiting-em row is open/open with the holder em; one with an answer is open/answered", () => {
    const path = join(tempDir(), "old.db");
    const db = new Database(path);
    for (const m of MIGRATIONS.slice(0, 141)) {
      db.run(m.sql);
      m.after?.(db, 10);
    }
    db.run("PRAGMA user_version = 141");
    const row = (
      cause: string,
      state: string,
      owner: string,
      deadline: number | null,
      a: string | null,
    ) =>
      db
        .query(
          `INSERT INTO blockers (card, project, owner, state, cause, detail, remedy_kind, remedy,
             recheck, opened_at, deadline_at, answer)
           VALUES ('A-1', 'p', ?, ?, ?, 'd', 'none', '', '{"kind":"stage"}', 1, ?, ?)`,
        )
        .run(owner, state, cause, deadline, a);
    row("waiting", "waiting-em", "em", null, null);
    row("answered", "waiting-em", "em", null, "try X");
    row("open", "open", "tl:p", 5_000, null);
    row("closed", "closed", "tl:p", null, null);
    db.close();
    const opened = Store.open(path, new FakeClock(START));
    if (!opened.ok) throw new Error("store");
    const by = (cause: string) =>
      opened.value.listBlockers({ all: true }).find((b) => b.cause === cause);
    expect(by("waiting")).toMatchObject({ state: "open", substate: "open", owner: "em", seq: 1 });
    expect(by("waiting")?.deadline_at).toBe(START + 24 * HOUR);
    expect(by("answered")).toMatchObject({ state: "open", substate: "answered", owner: "em" });
    expect(by("open")).toMatchObject({
      state: "open",
      substate: "open",
      owner: "tl:p",
      deadline_at: 5_000,
    });
    // The deleted recheck kind becomes the one that needs no fact.
    expect(by("open")?.recheck).toBe('{"kind":"holder-answer"}');
    expect(by("closed")).toMatchObject({ state: "closed", substate: "closed", deadline_at: null });
    opened.value.close();
  });

  test("a reset user_version runs it again and changes nothing", () => {
    const w = world();
    const b = w.open();
    w.store.close();
    const db = new Database(w.path);
    db.run("PRAGMA user_version = 141");
    db.close();
    const again = Store.open(w.path, new FakeClock(START));
    if (!again.ok) throw new Error("store");
    expect(again.value.getBlocker(b.id)).toMatchObject({ substate: "open", seq: 1 });
    again.value.close();
  });
});

describe("moveBlocker", () => {
  test("with the stored seq it raises it by 1 and writes one blocker.moved event", () => {
    const w = world();
    const b = w.open();
    expect(typeof w.store.moveBlocker).toBe("function");
    const moved = w.store.moveBlocker(b.id, b.seq, "overdue", b.owner, "deadline");
    expect(moved).toMatchObject({ substate: "overdue", seq: b.seq + 1, state: "open" });
    expect(w.events("blocker.moved")).toHaveLength(1);
    expect(w.events("blocker.moved")[0]?.data).toMatchObject({
      from: "open/open",
      to: "open/overdue",
    });
  });

  test("with a stale seq it writes nothing and returns the stored row", () => {
    const w = world();
    const b = w.open();
    expect(typeof w.store.moveBlocker).toBe("function");
    w.store.moveBlocker(b.id, b.seq, "overdue", b.owner, "deadline");
    const before = w.events("blocker.moved").length;
    const stale = w.store.moveBlocker(b.id, b.seq, "closed", b.owner, "x", {
      closing: { fact: "f", kind: "self" },
    });
    expect(w.events("blocker.moved")).toHaveLength(before);
    expect(stale).toMatchObject({ substate: "overdue", state: "open" });
  });

  test("a move outside the table throws", () => {
    const w = world();
    const b = w.open();
    expect(typeof w.store.moveBlocker).toBe("function");
    expect(() => w.store.moveBlocker(b.id, b.seq, "answered", b.owner, "x")).toThrow();
    expect(() => w.store.moveBlocker(b.id, b.seq, "open", "owner", "x")).toThrow();
    const closed = w.store.moveBlocker(b.id, b.seq, "closed", b.owner, "x", {
      closing: { fact: "f", kind: "self" },
    });
    expect(() => w.store.moveBlocker(b.id, closed.seq, "open", b.owner, "x")).toThrow();
  });

  test("the holder gives the deadline: 30 minutes for a TL, 24 hours for the EM", () => {
    const w = world();
    const b = w.open();
    expect(typeof w.store.moveBlocker).toBe("function");
    expect(b.deadline_at).toBe(START + 30 * MIN);
    const overdue = w.store.moveBlocker(b.id, b.seq, "overdue", b.owner, "d");
    const em = w.store.moveBlocker(b.id, overdue.seq, "open", "em", "d");
    expect(em).toMatchObject({ owner: "em", substate: "open", deadline_at: START + 24 * HOUR });
  });

  test("a recheck that is not the whole BlockerCheck schema is refused at write", () => {
    const w = world();
    for (const recheck of ['{"kind":"nope"}', '{"kind":"path-exists"}', '{"kind":"origin","x":1}'])
      expect(() =>
        w.store.openBlocker({
          card: "A-1",
          project: "p",
          cause: `bad${recheck.length}`,
          detail: "d",
          remedy_kind: "none",
          remedy: "",
          recheck,
        }),
      ).toThrow();
  });

  test("an open blocker with a null deadline is refused at write", () => {
    const w = world();
    w.store.close();
    const db = new Database(w.path);
    expect(() =>
      db
        .query(
          `INSERT INTO blockers (card, project, owner, state, substate, cause, detail, remedy_kind,
             remedy, recheck, opened_at, deadline_at)
           VALUES ('A-1', 'p', 'em', 'open', 'open', 'z', 'd', 'none', '', '{"kind":"holder-answer"}', 1, NULL)`,
        )
        .run(),
    ).toThrow();
    db.close();
  });

  test("a recheck that devd cannot read is refused at write", () => {
    const w = world();
    expect(() =>
      w.store.openBlocker({
        card: "A-1",
        project: "p",
        cause: "bad",
        detail: "d",
        remedy_kind: "none",
        remedy: "",
        recheck: "{}",
      }),
    ).toThrow();
  });

  test("no statement outside moveBlocker and the migration writes state, substate, owner or deadline_at", () => {
    const src = readFileSync(join(import.meta.dir, "../../../src/core/store.ts"), "utf8");
    const updates = [...src.matchAll(/UPDATE blockers SET([^`"]*)/g)].map((m) => m[0] ?? "");
    const writers = updates.filter((u) => /\b(state|substate|owner|deadline_at)\s*=/.test(u));
    expect(writers).toHaveLength(1);
    expect(writers[0]).toContain("substate = $substate");
    const tick = ["../../../src/tick/blocker.ts", "../../../src/tick/blocker-pass.ts"].map((f) =>
      readFileSync(join(import.meta.dir, f), "utf8"),
    );
    for (const text of tick) expect(text).not.toMatch(/updateBlocker|waiting-em/);
  });
});

describe("a missed deadline", () => {
  test("a TL blocker ends the pass open/open with the EM: one comment, one message, one event, 0 spawns", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    await w.pass(31);
    expect(w.get(b.id)).toMatchObject({
      state: "open",
      substate: "open",
      owner: "em",
      deadline_at: w.clock.now() + 24 * HOUR,
    });
    expect(w.fake.comments.filter((c) => c.body.startsWith("blocked on EM:"))).toHaveLength(1);
    expect(w.em()).toHaveLength(1);
    expect(w.events("blocker.missed")).toHaveLength(1);
    expect(w.spawned).toEqual([]);
    for (let i = 0; i < 10; i++) await w.pass(1);
    await w.pass(24 * 60);
    expect(w.events("blocker.missed")).toHaveLength(1);
    expect(w.em()).toHaveLength(1);
  });

  test("a comment that fails leaves it open/overdue with the TL, one miss event; the next good pass moves it", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    w.fake.failOps.add("comment");
    await w.pass(31);
    for (let i = 0; i < 5; i++) await w.pass(1);
    expect(w.get(b.id)).toMatchObject({ substate: "overdue", owner: "tl:p" });
    expect(w.events("blocker.missed")).toHaveLength(1);
    w.fake.failOps.delete("comment");
    await w.pass(1);
    expect(w.get(b.id)).toMatchObject({ substate: "open", owner: "em" });
    expect(w.events("blocker.missed")).toHaveLength(1);
    expect(w.em()).toHaveLength(1);
  });

  test("a fixture blocker is not moved", async () => {
    const w = world();
    w.fake.put("A-3", "Doing", "three", "text");
    w.store.appendEvent("card.created", { card: "A-3", actor: "verifier" });
    const b = w.open("A-3", "c3");
    expect(b.fixture).toBe(1);
    await w.pass(0);
    await w.pass(31);
    expect(w.get(b.id)).toMatchObject({ substate: "open", owner: "tl:p" });
  });

  test("an EM-held blocker 25 hours old is open/overdue with the holder em and moves no further", async () => {
    const w = world();
    const b = w.open();
    await w.pass(0);
    const done = await escalateBlocker(w.store, w.fake, b.id, "r", { by: "tl:p" });
    expect(done.ok).toBe(true);
    await w.pass(25 * 60);
    const moves = w.events("blocker.moved").length;
    await w.pass(60);
    await w.pass(24 * 60);
    expect(w.get(b.id)).toMatchObject({ substate: "overdue", owner: "em", state: "open" });
    expect(w.events("blocker.moved")).toHaveLength(moves);
  });

  test("the recheck kind stage is gone from the source", () => {
    const src = readFileSync(join(import.meta.dir, "../../../src/tick/blocker.ts"), "utf8");
    expect(src).not.toContain('z.literal("stage")');
  });
});

describe("a need blocker", () => {
  const need = (w: ReturnType<typeof world>, kind: string) =>
    needs.addOwnerNeed(w.store, {
      card: "A-1",
      what: `a ${kind}`,
      env: null,
      machine: "hq",
      project: "p",
      by: "eng:A-1",
      kind,
    });

  test("a TL-held need is delivered to its TL once", async () => {
    const w = world();
    need(w, "deploy");
    await w.pass(1);
    await w.pass(1);
    expect(
      w.store.messagesOf(["tl:p"]).filter((m) => m.message_kind === "blocker-tl"),
    ).toHaveLength(1);
  });

  test("a closed need blocker is terminal: no new blocker, and the need is no longer unmet", () => {
    const w = world();
    expect(typeof needs.openMissingNeedBlockers).toBe("function");
    const id = need(w, "credential");
    const b = w.store.listBlockers().find((x) => x.cause === `owner-need.${id}`);
    if (b === undefined) throw new Error("no blocker");
    w.store.closeBlocker(b.id, "answered", "em-answer");
    expect(needs.openMissingNeedBlockers(w.store)).toBe(0);
    expect(needs.unmetOwnerNeeds(w.store)).toEqual([]);
    expect(needs.ownerListNeeds(w.store)).toEqual([]);
  });
});

describe("the end of a card and the recheck holder-answer", () => {
  test("endCard closes each open blocker of the card with card-ended; another card's is unchanged", async () => {
    const w = world();
    const a = w.open("A-1", "x");
    const a2 = w.open("A-1", "y");
    const other = w.open("A-2", "x");
    w.store.endCard("A-1", "done");
    expect(w.get(a.id)).toMatchObject({
      state: "closed",
      substate: "closed",
      closing_kind: "card-ended",
    });
    expect(w.get(a2.id)).toMatchObject({ state: "closed", closing_kind: "card-ended" });
    expect(w.get(other.id)).toMatchObject({ state: "open", substate: "open" });
    for (let i = 0; i < 10; i++) await w.pass(1);
    expect(w.get(a.id).state).toBe("closed");
    expect(w.store.endCard("A-1", "done")).toEqual([]);
  });

  test("a changed tracker stage closes no blocker", async () => {
    const w = world();
    w.store.upsertTrackerCard({
      linear_id: LinearId.parse("A-1"),
      connection: "c",
      title: "one",
      state_id: "x",
      state_name: "In Progress",
      url: "u",
      refreshed_at: 1,
    });
    const b = w.open();
    w.store.upsertTrackerCard({
      linear_id: LinearId.parse("A-1"),
      connection: "c",
      title: "one",
      state_id: "y",
      state_name: "In Review",
      url: "u",
      refreshed_at: 2,
    });
    await w.pass(1);
    expect(w.get(b.id).state).toBe("open");
  });

  test("holder-answer stays open after an ack or a TL message, and closes when the EM's answer is stored", async () => {
    const w = world();
    const b = w.open();
    await w.pass(1);
    w.store.addDevdMessage({
      kind: "blocker-tl",
      type: "message",
      from: "devd",
      to: "tl:p",
      card_id: "A-1",
      text: "hello",
    });
    await w.pass(1);
    expect(w.get(b.id).state).toBe("open");
    const done = await escalateBlocker(w.store, w.fake, b.id, "r", { by: "tl:p" });
    expect(done.ok).toBe(true);
    await w.pass(1);
    expect(w.get(b.id).state).toBe("open");
    expect(answerBlocker(w.store, b.id, "do Y")).toBeNull();
    await w.pass(1);
    expect(w.get(b.id)).toMatchObject({ state: "closed", closing_kind: "em-answer" });
  });
});
