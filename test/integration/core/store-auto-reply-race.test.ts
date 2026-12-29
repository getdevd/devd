import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { Store } from "../../../src/core/store.ts";
import { raceWorkers, realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKER = join(import.meta.dir, "store-auto-reply-race.worker.ts");
const ROUNDS = 100;
const Reader = z.array(z.object({ data: z.string() }));
const Event = z.object({ ask_id: z.number(), recipient: z.string() });
const Results = z.array(z.number().nullable());

test("of two overlapping calls for one claimed ask, one stores the reply, in 100 rounds", async () => {
  const path = join(tempDir(), "devd.db");
  const opened = Store.open(path, realClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const setup = opened.value;
  const ids: number[] = [];
  for (let k = 0; k < ROUNDS; k++) {
    ids.push(
      setup.addMessage({
        kind: "session-ask",
        type: "ask",
        from: `eng:A-${k}`,
        to: "em",
        text: "q",
      }),
    );
  }
  for (let k = 0; k < ROUNDS; k += 10) {
    expect(setup.claimAnswerBatch("em", ids.slice(k, k + 10), "2026-10-20", 1000)).toEqual(
      ids.slice(k, k + 10),
    );
  }
  setup.close();

  // The longest wait: the race timeout, 40 s, which covers the 100 rounds and the start-up.
  const outs = await raceWorkers(
    WORKER,
    [
      [path, "1", String(ids[0]), String(ROUNDS)],
      [path, "0", String(ids[0]), String(ROUNDS)],
    ],
    join(tempDir(), "barrier"),
    undefined,
    40_000,
  );
  expect(outs.map((o) => o.exitCode)).toEqual([0, 0]);
  const [a, b] = outs.map((o) => Results.parse(JSON.parse(o.stdout.trim())));
  if (a === undefined || b === undefined) throw new Error("no results");

  const raw = new Database(path);
  try {
    for (let k = 0; k < ROUNDS; k++) {
      const pair = [a[k], b[k]];
      expect(pair.filter((r) => r === null)).toHaveLength(1);
      const id = pair.find((r) => r !== null);
      const replies = raw
        .query("SELECT id FROM messages WHERE reply_to = ? AND from_addr = 'auto:em'")
        .all(ids[k] ?? 0);
      expect(replies.map((r) => z.object({ id: z.number() }).parse(r).id)).toEqual([id ?? 0]);
    }
    const events = Reader.parse(
      raw.query("SELECT data FROM events WHERE kind = 'answerer.reply'").all(),
    ).map((e) => Event.parse(JSON.parse(e.data)));
    expect(events).toHaveLength(ROUNDS);
    for (const id of ids) {
      expect(events.filter((e) => e.ask_id === id && e.recipient === "em")).toHaveLength(1);
    }
  } finally {
    raw.close();
  }
}, 50_000);

test("concurrent poll processes store one reminder for an unanswered ask", async () => {
  const path = join(tempDir(), "devd.db");
  const now = realClock.now();
  const clock = { ...realClock, now: () => now - 11 * 60_000 };
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const ids = [0, 1].map((n) =>
    opened.value.addMessage({
      kind: "session-ask",
      type: "ask",
      from: `tl:p${n}`,
      to: "em",
      text: "help",
    }),
  );
  opened.value.close();
  const outs = await raceWorkers(
    join(import.meta.dir, "unanswered-em-race.worker.ts"),
    [
      [path, String(now)],
      [path, String(now)],
    ],
    join(tempDir(), "barrier"),
  );
  expect(outs.map((o) => o.exitCode)).toEqual([0, 0]);
  const check = Store.open(path, realClock);
  if (!check.ok) throw new Error(check.error.kind);
  expect(
    check.value
      .messagesOf(["em"])
      .filter((m) => m.from_addr === "poll")
      .map((m) => m.text),
  ).toEqual([
    `unanswered: 2 requests need an answer. Recent request IDs: ${ids.slice().reverse().join(", ")}. Full originals (filter IDs before display): devd messages em --json`,
  ]);
  check.value.close();
}, 50_000);
