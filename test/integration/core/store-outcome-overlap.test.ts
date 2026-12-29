import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { type OutcomeRequest, Store } from "../../../src/core/store.ts";
import { realClock, withDeadline } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ROUNDS = 100;
const N = z.object({ n: z.number() });

// The longest chain of waits: every reply of all rounds shares ROUNDS_MS, the exit wait
// after it is EXIT_MS. Their sum, 12 s, is below the test timeout and the manifest budget.
const ROUNDS_MS = 10_000;
const EXIT_MS = 2_000;

type Reply = { ok?: unknown; error?: string };

// A regression guard for the repeat-under-overlap path. The offsets vary the interleaving;
// they do not control it. `recordOutcome` must take its write lock first, as `claimCloseout`
// does, so a call that waits for the holder's commit then sees the holder's row.
test("a repeat that overlaps the first call returns repeated, with no busy error", async () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, realClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const setup = opened.value;
  const worker = new Worker(new URL("./store-outcome-overlap.worker.ts", import.meta.url));
  const started = realClock.now();
  // Settles on the thread's exit; a reply that is still pending when that happens fails.
  const exited = new Promise<never>((_, reject) => {
    worker.addEventListener("close", () => reject(new Error("the worker exited early")));
  });
  exited.catch(() => {});
  const reply = (): Promise<Reply> => {
    const left = Math.max(1, ROUNDS_MS - (realClock.now() - started));
    const next = new Promise<Reply>((resolve, reject) => {
      worker.onmessage = (e) => resolve(e.data);
      worker.onerror = (e) => reject(new Error(`worker failed: ${e.message}`));
    });
    return withDeadline("the worker reply", Promise.race([next, exited]), left);
  };
  const raw = new Database(path);
  raw.run("PRAGMA busy_timeout = 5000");
  try {
    const ready = reply();
    worker.postMessage({ open: path });
    await ready;
    for (let k = 0; k < ROUNDS; k++) {
      const session = `00000000-0000-4000-8000-${String(k).padStart(12, "0")}`;
      const card = `A-${k}`;
      setup.insertSession({
        session_id: session,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: `h${k}`,
        cwd: `/w/${card}`,
        status: "running",
        started_at: 1,
      });
      const data = { card, session };
      const req: OutcomeRequest = {
        outcome_id: `o-${k}`,
        card,
        session_id: session,
        attempt: 0,
        form: "done",
        data,
        reason: "done",
      };
      const content = `{"attempt":0,"card":"${card}","data":{"card":"${card}","session":"${session}"},"form":"done","reason":"done","session_id":"${session}"}`;
      raw.run("BEGIN IMMEDIATE");
      const ev = raw
        .query("INSERT INTO events (at, kind, data) VALUES (1, 'card.done', ?)")
        .run(JSON.stringify(data));
      const eventId = Number(ev.lastInsertRowid);
      raw.run("INSERT INTO outcomes VALUES (?, ?, ?)", [`o-${k}`, eventId, content]);
      raw.run("UPDATE sessions SET status = 'gone', exit_reason = 'done' WHERE session_id = ?", [
        session,
      ]);
      raw.run("INSERT INTO events (at, kind, data) VALUES (1, 'session.exit', ?)", [
        JSON.stringify({ session, name: `eng:${card}`, reason: "done" }),
      ]);
      raw.run(
        `INSERT INTO messages (type, from_addr, to_addr, text, created_at)
         VALUES ('message', 'devd', 'tl:p1', ?, 1)`,
        [`${card} ended (done)`],
      );
      const answer = reply();
      worker.postMessage({ call: req });
      await realClock.sleep(k % 20);
      raw.run("COMMIT");
      const res = await answer;
      expect(res.error).toBeUndefined();
      expect(res.ok).toEqual({ event_id: eventId, repeated: true });
      const one = (sql: string) =>
        N.parse(raw.query(sql).get({ $id: `o-${k}`, $card: card, $session: session })).n;
      expect(one("SELECT count(*) AS n FROM outcomes WHERE outcome_id = $id")).toBe(1);
      expect(
        one(
          "SELECT count(*) AS n FROM events WHERE kind = 'card.done' AND json_extract(data,'$.card') = $card",
        ),
      ).toBe(1);
      expect(
        one(
          "SELECT count(*) AS n FROM events WHERE kind = 'session.exit' AND json_extract(data,'$.session') = $session",
        ),
      ).toBe(1);
      expect(one("SELECT count(*) AS n FROM messages WHERE text LIKE $card || ' ended%'")).toBe(1);
    }
  } finally {
    worker.terminate();
    await withDeadline(
      "the worker exit",
      exited.catch(() => {}),
      EXIT_MS,
    );
    raw.close();
    setup.close();
  }
}, 14_000);
