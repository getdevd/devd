import { Database } from "bun:sqlite";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import { Store } from "../../src/core/store.ts";
import { tempDir } from "./tmp.ts";

export type SendWorld = {
  readonly store: Store;
  /** Stores a message of any type with any `reply_to`; returns its id. */
  readonly send: (type: "message" | "ask", from: string, to: string, replyTo?: number) => number;
};

export function sendWorld(): SendWorld {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const db = new Database(path, { strict: true });
  const send: SendWorld["send"] = (type, from, to, replyTo) => {
    const res = db
      .query(
        `INSERT INTO messages (type, from_addr, to_addr, text, reply_to, created_at)
         VALUES ($type, $from, $to, 'x', $replyTo, 1)`,
      )
      .run({ type, from, to, replyTo: replyTo ?? null });
    return Number(res.lastInsertRowid);
  };
  return { store: opened.value, send };
}
