import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("an ask takes the write lock before it reads the earlier answer", () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(5_000), { busyTimeoutMs: 0 });
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const peer = new Database(path);
  peer.run("PRAGMA busy_timeout = 0");
  const query = Database.prototype.query;
  let peerError: unknown = null;
  let peerTried = false;
  // A real competing write between the read of the earlier answer and the insert; no timer.
  const patched = function (this: Database, sql: string) {
    if (this !== peer && !peerTried && sql.trim().startsWith("INSERT INTO messages")) {
      peerTried = true;
      try {
        peer.run("INSERT INTO events (at, kind, data) VALUES (1, 'peer.write', '{}')");
      } catch (error) {
        peerError = error;
      }
    }
    return query.call(this, sql);
  };
  const put = (value: unknown) =>
    Object.defineProperty(Database.prototype, "query", { value, configurable: true });
  put(patched);
  try {
    let id = 0;
    expect(() => {
      id = store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: "eng:A-1",
        to: "tl:p",
        text: "which order?",
      });
    }).not.toThrow();
    expect(peerTried).toBe(true);
    expect(peerError).toMatchObject({ code: "SQLITE_BUSY" });
    expect(store.getMessage(id)?.text).toBe("which order?");
  } finally {
    put(query);
    peer.close();
    store.close();
  }
});
