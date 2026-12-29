import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { Store } from "../../../src/core/store.ts";
import { realClock, withDeadline } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const N = z.object({ n: z.number() });
const DAY = "2026-10-20";
const ROUNDS = 100;
// Longest chain of waits in one test: every wait of the start-up and the rounds draws on
// one TOTAL_MS (20 s); the two exit waits after it are EXIT_MS each (3 s). The sum, 23 s,
// is below the test timeout (30 s) and the manifest budget (25 s).
const TOTAL_MS = 20_000;
const EXIT_MS = 1_500;

type Reply = { ok?: unknown; error?: string };

function thread(left: () => number) {
  const worker = new Worker(new URL("./store-answer-claim-overlap.worker.ts", import.meta.url));
  const closed = new Promise<never>((_, reject) => {
    worker.addEventListener("close", () => reject(new Error("the worker exited early")));
  });
  closed.catch(() => {});
  const reply = (): Promise<Reply> => {
    const next = new Promise<Reply>((resolve, reject) => {
      worker.onmessage = (e) => resolve(e.data);
      worker.onerror = (e) => reject(new Error(`worker failed: ${e.message}`));
    });
    return withDeadline("the worker reply", Promise.race([next, closed]), left());
  };
  return { worker, reply, closed };
}

type Thread = ReturnType<typeof thread>;

async function race(
  path: string,
  claims: { recipient: string; ids: number[]; cap: number }[],
  rounds: (threads: Thread[], flag: SharedArrayBuffer) => Promise<void>,
) {
  const flag = new SharedArrayBuffer(4);
  const started = realClock.now();
  const left = () => Math.max(1, TOTAL_MS - (realClock.now() - started));
  const threads = claims.map(() => thread(left));
  try {
    for (const t of threads) {
      const ready = t.reply();
      t.worker.postMessage({ open: path, flag });
      await ready;
    }
    await rounds(threads, flag);
  } finally {
    for (const t of threads) t.worker.terminate();
    const exits = threads.map((t) =>
      withDeadline(
        "the worker exit",
        t.closed.catch(() => {}),
        EXIT_MS,
      ),
    );
    const failed = (await Promise.allSettled(exits)).filter((r) => r.status === "rejected");
    expect(failed).toHaveLength(0);
  }
}

async function oneRound(
  threads: Thread[],
  flag: SharedArrayBuffer,
  claims: { recipient: string; ids: number[]; cap: number }[],
): Promise<unknown[]> {
  const flagView = new Int32Array(flag);
  Atomics.store(flagView, 0, 0);
  const replies = threads.map((t) => t.reply());
  threads.forEach((t, i) => {
    const c = claims[i];
    t.worker.postMessage({ claim: { ...c, day: DAY } });
  });
  Atomics.store(flagView, 0, 1);
  Atomics.notify(flagView, 0);
  const got = await Promise.all(replies);
  for (const r of got) expect(r.error).toBeUndefined();
  return got.map((r) => r.ok);
}

function open(path: string): Store {
  const s = Store.open(path, realClock);
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

test("of two overlapping claims for the same asks, one wins, in 100 rounds", async () => {
  const path = join(tempDir(), "devd.db");
  const setup = open(path);
  const raw = new Database(path);
  try {
    await race(
      path,
      [
        { recipient: "em", ids: [], cap: 100_000 },
        { recipient: "em", ids: [], cap: 100_000 },
      ],
      async (threads, flag) => {
        for (let k = 0; k < ROUNDS; k++) {
          const ids = [1, 2].map(() =>
            setup.addMessage({
              kind: "session-ask",
              type: "ask",
              from: `eng:A-${k}`,
              to: "em",
              text: "q",
            }),
          );
          const claim = { recipient: "em", ids, cap: 100_000 };
          const out = await oneRound(threads, flag, [claim, claim]);
          expect(out.filter((o) => o === null)).toHaveLength(1);
          expect(out.filter((o) => Array.isArray(o) && o.join() === ids.join())).toHaveLength(1);
          expect(
            N.parse(
              raw.query("SELECT count(*) AS n FROM events WHERE kind = 'answerer.batch'").get(),
            ).n,
          ).toBe(k + 1);
          expect(N.parse(raw.query("SELECT sum(calls) AS n FROM answerer_calls").get()).n).toBe(
            k + 1,
          );
        }
      },
    );
  } finally {
    raw.close();
    setup.close();
  }
}, 30_000);

test("at cap 1, claims for em and tl:p at once make one batch and a count of 1", async () => {
  const path = join(tempDir(), "devd.db");
  const setup = open(path);
  const a = setup.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "em",
    text: "q",
  });
  const b = setup.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-2",
    to: "tl:p",
    text: "q",
  });
  const claims = [
    { recipient: "em", ids: [a], cap: 1 },
    { recipient: "tl:p", ids: [b], cap: 1 },
  ];
  try {
    await race(path, claims, async (threads, flag) => {
      const out = await oneRound(threads, flag, claims);
      expect(out.filter((o) => o === null)).toHaveLength(1);
    });
    setup.close();
    const again = open(path);
    expect(again.eventsOfKind("answerer.batch")).toHaveLength(1);
    const raw = new Database(path);
    expect(N.parse(raw.query("SELECT sum(calls) AS n FROM answerer_calls").get()).n).toBe(1);
    raw.close();
    again.close();
  } catch (e) {
    setup.close();
    throw e;
  }
}, 30_000);
