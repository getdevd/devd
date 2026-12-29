/** `openOwnerRequests` reads only the rows that can be open, not the history of em and the owner. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { openOwnerRequests, remindEmOfOwnerRequests } from "../../../src/tick/owner-reminder.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MIN = 60_000;
const NOW = 1_800_000_000_000;

function world() {
  const path = join(tempDir(), "devd.db");
  const clock = new FakeClock(NOW);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const raw = new Database(path);
  const add = (o: {
    type?: string;
    from?: string;
    to?: string;
    text: string;
    at: number;
    closed?: boolean;
    escalated?: number;
    replyTo?: number;
  }): number => {
    raw.run(
      `INSERT INTO messages (type, from_addr, to_addr, text, created_at, closed_at, escalated_from, reply_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        o.type ?? "message",
        o.from ?? "tl:p",
        o.to ?? "owner",
        o.text,
        o.at,
        o.closed ? o.at : null,
        o.escalated ?? null,
        o.replyTo ?? null,
      ],
    );
    return Number(raw.query<{ id: number }, []>("SELECT last_insert_rowid() AS id").get()?.id ?? 0);
  };
  return { store, raw, add, clock };
}

describe("openOwnerRequests reads", () => {
  test("returns the open requests from a few rows, among 5,000 closed ones", () => {
    const w = world();
    const { store, raw, add } = w;
    raw.run("BEGIN");
    for (let i = 0; i < 5000; i++) {
      const id = add({
        type: "ask",
        from: "em",
        to: "tl:p",
        text: `old ${i}`,
        at: 1000 + i,
        closed: true,
      });
      add({ from: "tl:p", to: "em", text: `reply ${i}`, at: 1000 + i, replyTo: id });
    }
    raw.run("COMMIT");
    const t = NOW - 100 * MIN;
    const open = add({ type: "ask", text: "open ask", at: t });
    const asked = add({ type: "ask", from: "tl:q", text: "answered ask", at: t + 1 });
    add({ from: "owner", to: "tl:q", text: "the answer", at: t + 2, replyTo: asked });
    add({ type: "ask", text: "closed ask", at: t + 3, closed: true });
    const flagged = add({ from: "tick", to: "owner", text: "flagged to owner", at: t + 4 });
    const notice = add({ from: "tick", to: "em", text: "flagged notice at em", at: t + 5 });
    const answeredFlag = add({ from: "tick", to: "owner", text: "flag answered", at: t + 6 });
    add({ from: "owner", to: "em", text: "ok", at: t + 7, replyTo: answeredFlag });
    const named = add({ from: "tick", to: "owner", text: "flag closed by event", at: t + 8 });
    const escalated = add({ type: "ask", text: "escalated copy", at: t + 9, escalated: open });
    for (const id of [flagged, notice, answeredFlag, named, escalated])
      store.appendEvent("owner.push-class", {
        message: id,
        class: "BLOCKED",
        owner_must_clear: true,
      });
    store.appendEvent("owner.request-closed", { message: named, reason: "done" });
    store.appendEvent("tick.notice", { to: "owner", text: "flagged to owner", key: "k:1" });
    // Two notices with one key, and two alerts that differ in a measurement, fold.
    const n2 = add({ from: "tick", to: "owner", text: "flagged to owner", at: t + 10 });
    store.appendEvent("owner.push-class", {
      message: n2,
      class: "BLOCKED",
      owner_must_clear: true,
    });
    const a1 = add({ from: "poll", to: "owner", text: "disk at 90 percent", at: t + 11 });
    const a2 = add({ from: "poll", to: "owner", text: "disk at 95 percent", at: t + 12 });
    for (const id of [a1, a2])
      store.appendEvent("owner.push-class", {
        message: id,
        class: "BLOCKED",
        owner_must_clear: true,
      });

    let rows = 0;
    // Count the message rows that each read of the store returns; a read that this build does not
    // have is skipped, so a build that reads the whole history fails the count below.
    for (const name of ["messagesOf", "openAsksTo", "messagesByIds"]) {
      const read: unknown = Reflect.get(store, name);
      if (typeof read !== "function") continue;
      Reflect.set(store, name, (...a: unknown[]) => {
        const r: unknown = Reflect.apply(read, store, a);
        if (Array.isArray(r)) rows += r.length;
        return r;
      });
    }

    const got = openOwnerRequests(store);
    expect(got.map((r) => r.id)).toEqual([open, flagged, notice, n2, a1, a2]);
    expect(got.map((r) => r.group)).toEqual([
      "tl:p\n\nopen ask",
      "k:1",
      "tick\n\nflagged notice at em",
      "k:1",
      "poll\n\ndisk at #",
      "poll\n\ndisk at #",
    ]);
    expect(rows).toBeLessThan(50);

    // The reminder folds repeats: two notices with one key, and two alerts that differ only in a
    // measurement, each give one line with both ids and a count of 2.
    store.insertSession({
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 0,
    });
    const reminder = remindEmOfOwnerRequests(store, {}, NOW);
    const text = reminder === null ? "" : (store.getMessage(reminder)?.text ?? "");
    const listed = text.split("\n").slice(1);
    expect(listed.length).toBe(4);
    expect(listed.filter((l) => l.includes("(x2)")).length).toBe(2);
    expect(listed.some((l) => l.startsWith(`ids ${flagged},${n2} |`) && l.endsWith("(x2)"))).toBe(
      true,
    );
    expect(listed.some((l) => l.startsWith(`ids ${a1},${a2} |`) && l.endsWith("(x2)"))).toBe(true);
  });

  test("a second reminder inside the period is not sent", () => {
    const w = world();
    w.store.insertSession({
      session_id: "em1",
      name: "em",
      role: "em",
      card_id: null,
      project: null,
      machine: "local",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 0,
    });
    w.add({ type: "ask", text: "open ask", at: NOW - 100 * MIN });
    const config: Config = {};
    const first = remindEmOfOwnerRequests(w.store, config, NOW);
    expect(first).not.toBeNull();
    expect(remindEmOfOwnerRequests(w.store, config, NOW + MIN)).toBeNull();
  });
});
