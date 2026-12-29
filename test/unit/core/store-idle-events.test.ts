import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const row: NewSession = {
  session_id: "11111111-1111-4111-8111-111111111111",
  name: "eng:A-1",
  role: "engineer",
  card_id: "A-1",
  project: null,
  machine: "hq",
  runtime: "claude",
  handle: "devd-session-1",
  cwd: "/w/A-1",
  status: "running",
  started_at: 7_000,
};

test("setIdleSince logs an event only when the state changes", () => {
  const res = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
  if (!res.ok) throw new Error(res.error.kind);
  const store = res.value;
  store.insertSession(row);
  const kinds = () =>
    store
      .listEvents()
      .map((e) => e.kind)
      .filter((k) => k === "session.idle" || k === "session.active");
  store.setIdleSince(row.session_id, null);
  expect(kinds()).toEqual([]);
  store.setIdleSince(row.session_id, 100);
  store.setIdleSince(row.session_id, 200);
  expect(kinds()).toEqual(["session.idle"]);
  store.setIdleSince(row.session_id, null);
  store.setIdleSince(row.session_id, null);
  expect(kinds()).toEqual(["session.idle", "session.active"]);
  store.close();
});

test("an idle transition takes the write lock before reading its previous state", () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(5_000), { busyTimeoutMs: 0 });
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(row);
  const peer = new Database(path);
  peer.run("PRAGMA busy_timeout = 0");
  let peerError: unknown;
  try {
    expect(() =>
      store.setIdleSince(row.session_id, 100, () => {
        // Try a real competing write exactly between the read and update; no timer or sleep.
        try {
          peer
            .query("UPDATE sessions SET idle_since = 50 WHERE session_id = ?")
            .run(row.session_id);
        } catch (error) {
          peerError = error;
        }
      }),
    ).not.toThrow();
    expect(peerError).toMatchObject({ code: "SQLITE_BUSY" });
    expect(store.getSession(row.session_id)?.idle_since).toBe(100);
    expect(store.eventsOfKind("session.idle")).toHaveLength(1);
    // The competing connection can write normally once the transition has finished.
    expect(() =>
      peer.query("UPDATE sessions SET idle_since = 200 WHERE session_id = ?").run(row.session_id),
    ).not.toThrow();
  } finally {
    peer.close();
    store.close();
  }
});
