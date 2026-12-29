/** One definition of an open owner request: the digest, `devd owner` and the finish rule read it. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { cardFinished } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { buildOwnerDigest } from "../../../src/tick/em-digest.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 10, 12, 0);
const state = (n: string) => n;
const conn: NonNullable<Config["connections"]>[string] = {
  kind: "linear",
  workspace: "w",
  team: "t",
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
};
const CONFIG: Config = {
  connections: { a: conn, b: conn },
  projects: { pa: { repo: "/r", connection: "a" }, pb: { repo: "/r", connection: "b" } },
};

function world() {
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(NOW);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const raw = new Database(path);
  const card = (id: string, st: string, connection = "a") =>
    store.upsertTrackerCard({
      connection,
      linear_id: LinearId.parse(id),
      title: `title ${id}`,
      state_id: state(st),
      state_name: st,
      url: "u",
      refreshed_at: 1,
    });
  const engineer = (id: string, project: string) =>
    store.insertSession({
      session_id: `s-${id}-${project}`,
      name: `eng:${id}`,
      role: "engineer",
      card_id: id,
      project,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: dir,
      status: "running",
      started_at: 1,
    });
  /** An open em row of class owner-decision, acked; options set the rest. */
  const em = (
    text: string,
    o: { cls?: string; age?: number; closed?: boolean; escalated?: boolean; cardId?: string } = {},
  ): number => {
    raw.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, created_at, acked_at, message_class,
         card_id, closed_at, escalated_from)
       VALUES ('message', 'ops', 'em', ?, ?, ?, ?, ?, ?, ?)`,
      [
        text,
        NOW - (o.age ?? HOUR),
        NOW,
        o.cls ?? "owner-decision",
        o.cardId ?? null,
        o.closed ? NOW : null,
        o.escalated ? 1 : null,
      ],
    );
    return Number(raw.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()?.id ?? 0);
  };
  const digest = (write: boolean) => buildOwnerDigest(store, CONFIG, { HOME: dir }, NOW, { write });
  const row = (id: number) => store.getMessage(id);
  return { store, raw, card, engineer, em, digest, row, dir, clock };
}

describe("what is an open owner request", () => {
  test("an acked em owner-decision row counts; other rows do not", () => {
    const w = world();
    w.card("A-1", "Todo");
    const ok = w.em("pick one for A-1");
    w.em("finding A-1", { cls: "owner-finding" });
    w.em("closed A-1", { closed: true });
    w.em("copy A-1", { escalated: true });
    w.em("old A-1", { age: 8 * 24 * HOUR });
    expect(w.digest(false).you).toEqual(["pick one for title A-1 (A-1)"]);
    expect(w.store.openOwnerMessages(NOW - 7 * 24 * HOUR).map((m) => m.id)).toEqual([ok]);
    expect(w.store.countOlderOwnerRequests(NOW - 7 * 24 * HOUR)).toBe(1);
  });

  test("an em row naming no card stays open", () => {
    const w = world();
    const id = w.em("no card named here");
    expect(w.digest(true).you).toHaveLength(1);
    expect(w.row(id)?.closed_at).toBeNull();
  });
});

describe("requests of finished cards", () => {
  test("both digests leave them out of You and close none", () => {
    const w = world();
    w.card("A-1", "Done");
    w.card("A-2", "Canceled");
    w.card("A-3", "Done");
    w.card("A-4", "Todo");
    const done = w.em("done A-1");
    const canceled = w.em("canceled A-2");
    const mixed = w.em("mixed A-3 and A-4");
    const unknown = w.em("unknown A-99");
    const ask = w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "em",
      to: "owner",
      text: "approve?",
      card_id: "A-1",
    });
    const quiet = w.digest(false);
    expect(quiet.you).toHaveLength(2);
    expect(quiet.you.join("\n")).toContain("mixed title A-3 (A-3) and title A-4 (A-4)");
    expect(quiet.you.join("\n")).toContain("unknown A-99");
    expect(w.store.openOwnerMessages()).toHaveLength(5);
    expect(w.digest(true).you).toHaveLength(2);
    for (const id of [done, canceled, ask]) expect(w.row(id)?.closed_at).toBeNull();
    expect(w.row(mixed)?.closed_at).toBeNull();
    expect(w.row(unknown)?.closed_at).toBeNull();
  });

  test("an id with no tracker row is not finished", () => {
    const w = world();
    expect(cardFinished(w.store, CONFIG, "Z-1", null)).toBe(false);
  });
});

describe("closing by hand", () => {
  test("closeOwnerMessage closes an acked em owner-decision row, and no other em row", () => {
    const w = world();
    const id = w.em("x");
    const finding = w.em("y", { cls: "owner-finding" });
    expect(w.store.closeOwnerMessage(finding)).toBe("not-owner");
    expect(typeof w.store.closeOwnerMessage(id)).toBe("object");
    expect(w.row(id)?.close_reason).toBeNull();
    expect(w.store.closeOwnerMessage(id)).toBe("closed");
  });
});
