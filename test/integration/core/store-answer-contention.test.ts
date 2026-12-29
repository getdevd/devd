import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { describeRunError, type RunOutput, run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { childEnv, recordChild } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STORE = resolve(import.meta.dir, "../../../src/core/store.ts");
const CLOCK = resolve(import.meta.dir, "../../../src/core/clock.ts");
/** Longest chain in one test: two file waits and two child runs, 2 + 2 + 2.5 + 2.5 = 9 s at worst. */
const WAIT_MS = 2_000;
const CHILD_MS = 2_500;
const UPDATE = 77;

const CHILD = `
import { Store } from ${JSON.stringify(STORE)};
import { FakeClock } from ${JSON.stringify(CLOCK)};
const [path, id, update] = process.argv.slice(1);
const s = Store.open(path, new FakeClock(1));
if (!s.ok) { console.error("open " + s.error.kind + " " + JSON.stringify(s.error)); process.exit(2); }
try {
  console.log(JSON.stringify(s.value.answerOwnerAsk(Number(id), "yes", Number(update))));
} catch (e) {
  console.log(JSON.stringify({ error: e.code ?? String(e) }));
  process.exit(3);
}
`;

type Done = Promise<RunOutput>;
const children: Done[] = [];
const aborts: AbortController[] = [];
let holdDir = "";

function open(path: string): Store {
  const s = Store.open(path, new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

/** Runs one child; `run()` kills its process group at the bound, so no child outlives it. */
function start(db: string, askId: number, env: Record<string, string>): Done {
  const abort = new AbortController();
  aborts.push(abort);
  const child = run(
    {
      cmd: "bun",
      args: ["-e", CHILD, "--", db, String(askId), String(UPDATE)],
      purpose: "test: answerOwnerAsk in a second process",
      timeoutMs: CHILD_MS,
      env: childEnv("/nonexistent/devd-test-home", { DEVD_TEST_ANSWER_HOLD: holdDir, ...env }),
    },
    {
      clock: realClock,
      logger: new MemoryLogger(realClock),
      onSpawn: recordChild,
      signal: abort.signal,
    },
  ).then((res) => {
    if (!res.ok) throw new Error(describeRunError(res.error));
    return res.value;
  });
  children.push(child);
  return child;
}

async function waitFor(file: string): Promise<void> {
  const stop = realClock.now() + WAIT_MS;
  while (!existsSync(join(holdDir, file)) && realClock.now() < stop) await realClock.sleep(10);
  expect(existsSync(join(holdDir, file))).toBe(true);
}

const Count = z.object({ n: z.number() });

function setup(): { db: string; store: Store; askId: number } {
  const dir = tempDir("devd-contention-");
  holdDir = join(dir, "hold");
  mkdirSync(holdDir);
  for (const f of ["held", "tried", "release"]) expect(existsSync(join(holdDir, f))).toBe(false);
  const db = join(dir, "store.db");
  const store = open(db);
  const askId = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: "eng:A-1",
    to: "owner",
    text: "q",
  });
  return { db, store, askId };
}

/** Runs every step even when an earlier one throws, then reports every error. */
async function cleanup(): Promise<void> {
  const errors: unknown[] = [];
  try {
    if (holdDir !== "" && existsSync(holdDir)) writeFileSync(join(holdDir, "release"), "");
  } catch (e) {
    errors.push(e);
  }
  try {
    for (const abort of aborts.splice(0)) abort.abort();
    await Promise.allSettled(children.splice(0));
  } catch (e) {
    errors.push(e);
  }
  try {
    if (holdDir !== "") rmSync(dirname(holdDir), { recursive: true, force: true });
  } catch (e) {
    errors.push(e);
  }
  holdDir = "";
  if (errors.length > 0) throw new AggregateError(errors, "cleanup failed");
}

describe("answerOwnerAsk under contention", () => {
  test("with the hook variables unset it creates no file and keeps the busy timeout", async () => {
    const saved = [process.env.DEVD_TEST_ANSWER_HOLD, process.env.DEVD_TEST_BUSY_MS];
    delete process.env.DEVD_TEST_ANSWER_HOLD;
    delete process.env.DEVD_TEST_BUSY_MS;
    const proto = Database.prototype;
    const original = proto.run;
    const seen: Database[] = [];
    proto.run = function (this: Database, ...args: Parameters<Database["run"]>) {
      if (args[0].includes("busy_timeout")) seen.push(this);
      return original.apply(this, args);
    };
    const Timeout = z.object({ timeout: z.number() });
    try {
      const { askId, store } = setup();
      proto.run = original;
      // The writable connection is the last one that set a busy timeout.
      const conn = seen.at(-1);
      expect(conn).toBeDefined();
      if (conn === undefined) return;
      const timeout = () => Timeout.parse(conn.query("PRAGMA busy_timeout").get()).timeout;
      expect(timeout()).toBe(5000);
      expect(typeof store.answerOwnerAsk(askId, "yes", UPDATE)).toBe("number");
      expect(timeout()).toBe(5000);
      expect(readdirSync(holdDir)).toEqual([]);
    } finally {
      proto.run = original;
      if (saved[0] !== undefined) process.env.DEVD_TEST_ANSWER_HOLD = saved[0];
      if (saved[1] !== undefined) process.env.DEVD_TEST_BUSY_MS = saved[1];
      await cleanup();
    }
  });

  test("a second process meets the held write lock and fails busy", async () => {
    try {
      const { db, askId } = setup();
      const first = start(db, askId, {});
      await waitFor("held");
      const second = start(db, askId, { DEVD_TEST_BUSY_MS: "200" });
      const r2 = await second;
      expect(r2.exitCode).toBe(3);
      expect(JSON.parse(r2.stdout)).toEqual({ error: "SQLITE_BUSY" });
      expect(existsSync(join(holdDir, "tried"))).toBe(true);
      writeFileSync(join(holdDir, "release"), "");
      const r1 = await first;
      expect(r1.exitCode).toBe(0);
      expect(typeof JSON.parse(r1.stdout)).toBe("number");
    } finally {
      await cleanup();
    }
  });

  test("two processes with one update store one reply and one event", async () => {
    try {
      const { db, store, askId } = setup();
      const first = start(db, askId, {});
      await waitFor("held");
      const second = start(db, askId, { DEVD_TEST_BUSY_MS: "20000" });
      await waitFor("tried");
      writeFileSync(join(holdDir, "release"), "");
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1.exitCode).toBe(0);
      expect(r2.exitCode).toBe(0);
      expect(typeof JSON.parse(r1.stdout)).toBe("number");
      expect(JSON.parse(r2.stdout)).toBe("repeat");
      const replies = () => {
        const ro = new Database(db, { readonly: true });
        try {
          const row = ro
            .query("SELECT COUNT(*) AS n FROM messages WHERE reply_to = $id")
            .get({ $id: askId });
          return { length: Count.parse(row).n };
        } finally {
          ro.close();
        }
      };
      expect(replies().length).toBe(1);
      expect(store.eventsOfKind("owner.reply")).toHaveLength(1);
      expect(store.answerOwnerAsk(askId, "again", UPDATE)).toBe("repeat");

      // Many replies stay possible; the owner reply path takes one per ask.
      const extra = store.answerMessage(askId, "em", "more");
      expect(extra.ok).toBe(true);
      expect(replies().length).toBe(2);
      expect(store.answerOwnerAsk(askId, "other", UPDATE + 1)).toBe("closed");
      expect(replies().length).toBe(2);
      expect(store.eventsOfKind("owner.reply")).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });
});
