import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { realClock, withDeadline } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Every wait in the file shares one deadline: the file's manifest budget (FILE_MS) less a
// margin for process start and teardown. The waits are only hang guards; the expect lines
// prove the behavior. A fixed short wait would also time the thread's cold module load.
const FILE_MS = 20_000;
const MARGIN_MS = 1_000;
const FILE_END = realClock.now() + FILE_MS - MARGIN_MS;
const left = (): number => Math.max(0, FILE_END - realClock.now());

const USAGE = {
  input_tokens: 10,
  cache_read_tokens: 20,
  cache_creation_tokens: 30,
  output_tokens: 40,
};

function seed(store: Store, id: string, card: string): void {
  store.insertSession({
    session_id: id,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: id,
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
}

const at = (path: string): string => new URL(path, import.meta.url).href;

/**
 * A thread that runs checkSessions. Its runner reports "start" when the usage read begins,
 * so the main thread, which holds the write lock and is never blocked, knows the call is on
 * its way to the store. The code is inline, so the base run needs no further file.
 */
const CALLER = `
import { Database } from "bun:sqlite";
import { checkSessions } from "${at("../../../src/cli/poll.ts")}";
import { ok } from "${at("../../../src/core/result.ts")}";
import { storedVerifyResults } from "${at("../../../src/gates/review/verify-results.ts")}";
import { gitRunner } from "${at("../../../src/vcs/git.ts")}";
import { refreshSessions } from "${at("../../../src/sessions/lifecycle.ts")}";
import { realClock } from "${at("../../helpers/race.ts")}";
import { StubRunner } from "${at("../../helpers/stub-runner.ts")}";
const USAGE = ${JSON.stringify(USAGE)};
// Counts how the usage transaction of the store starts. The wrapper returns a function
// that notes a direct (deferred) call and a call of .immediate, and runs the real one.
const tx = { deferred: 0, immediate: 0 };
const realTransaction = Database.prototype.transaction;
Database.prototype.transaction = function (fn, ...rest) {
  const run = realTransaction.call(this, fn, ...rest);
  if (!String(fn).includes("cache_creation_tokens = $cache_creation_tokens")) return run;
  // A Proxy cannot change the immediate property of a transaction, which is read-only.
  const counted = (...args) => {
    tx.deferred++;
    return run(...args);
  };
  counted.immediate = (...args) => {
    tx.immediate++;
    return run.immediate(...args);
  };
  return counted;
};
self.onmessage = async (e) => {
  if (e.data.kind !== "home") return;
  const home = e.data.home;
  class Runner extends StubRunner {
    async usage(ref) {
      if (ref.sessionId !== "s1") return ok(null);
      // The main thread takes the write lock now and answers; the store call comes after.
      const locked = new Promise((resolve) => {
        self.addEventListener("message", (m) => { if (m.data.kind === "locked") resolve(); });
      });
      postMessage({ kind: "start" });
      await locked;
      return ok(USAGE);
    }
  }
  const runner = new Runner();
  runner.status_.set("s1", "running");
  runner.status_.set("other", "running");
  const errs = [];
  const never = () => { throw new Error("never"); };
  const deps = {
    clock: realClock, env: { HOME: home }, cwd: home, out: () => {},
    err: (t) => { errs.push(t); }, which: () => null,
    tracker: never, reviewer: never, verifyResults: storedVerifyResults,
    runner: () => runner, git: gitRunner, codeHost: never, readStdin: async () => "",
  };
  const thrown = await checkSessions(deps, { claude_model: "m" }, refreshSessions).then(
    () => "none",
    (err) => String(err),
  );
  postMessage({ kind: "result", thrown, errs: errs.join(""), tx });
};
`;

type Result = { thrown: string; errs: string; tx: { deferred: number; immediate: number } };

function rows(path: string) {
  const db = new Database(path, { readonly: true });
  db.run("PRAGMA busy_timeout = 5000");
  try {
    return {
      session: db
        .query(
          "SELECT input_tokens i, cache_read_tokens r, cache_creation_tokens c, output_tokens o FROM sessions WHERE session_id = 's1'",
        )
        .all(),
      cards: db
        .query(
          "SELECT card_id, input_tokens i, cache_read_tokens r, cache_creation_tokens c, output_tokens o FROM cards",
        )
        .all(),
      count: db.query("SELECT COUNT(*) n FROM sessions").all(),
    };
  } finally {
    db.close();
  }
}

/**
 * Runs checkSessions in a thread. When its usage read starts, this thread takes the write
 * lock and answers, and only then does the thread go on to the store. The lock is kept until,
 * when `commitEarly`, the writer has committed right away; otherwise until the
 * call has returned.
 */
async function checkWithWriter(commitEarly: boolean) {
  const home = tempDir();
  const devd = join(home, ".devd");
  mkdirSync(devd);
  writeFileSync(join(devd, "config.json"), JSON.stringify({ claude_model: "m" }));
  const path = join(devd, "devd.db");
  const opened = Store.open(path, realClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  seed(opened.value, "s1", "A-1");
  seed(opened.value, "other", "A-2");
  opened.value.insertCardIfMissing({
    card_id: CardId.parse("A-1"),
    repo: "r",
    card_class: "1-3",
    spawn_time: 1,
    merge_time: null,
    wall_time_ms: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
  });
  opened.value.close();

  const url = URL.createObjectURL(new Blob([CALLER], { type: "text/javascript" }));
  const worker = new Worker(url);
  // Both promises exist before the thread starts, so no message is missed.
  const started = new Promise<void>((resolve) => {
    worker.addEventListener("message", (e: MessageEvent<{ kind: string }>) => {
      if (e.data.kind === "start") resolve();
    });
  });
  const closed = new Promise<void>((resolve) => worker.addEventListener("close", () => resolve()));
  const result = new Promise<Result>((resolve, reject) => {
    worker.addEventListener("message", (e: MessageEvent<{ kind: string } & Partial<Result>>) => {
      if (e.data.kind !== "result") return;
      resolve({
        thrown: e.data.thrown ?? "",
        errs: e.data.errs ?? "",
        tx: e.data.tx ?? { deferred: -1, immediate: -1 },
      });
    });
    worker.addEventListener("error", (e) => reject(new Error(`worker failed: ${e.message}`)));
  });
  result.catch(() => {});

  const holder = new Database(path);
  holder.run("PRAGMA busy_timeout = 5000");
  try {
    worker.postMessage({ kind: "home", home });
    await withDeadline("the call starts", started, left());
    holder.run("BEGIN IMMEDIATE");
    holder.run("UPDATE sessions SET handle = handle || 'x' WHERE session_id = 'other'");
    worker.postMessage({ kind: "locked" });
    if (commitEarly) {
      // The short writer commits at once; the spy and the final rows show the outcome.
      holder.run("COMMIT");
    }
    const got = await withDeadline("checkSessions", result, left());
    if (!commitEarly) holder.run("COMMIT");
    return { ...got, path };
  } finally {
    if (holder.inTransaction) holder.run("ROLLBACK");
    holder.close();
    worker.terminate();
    await withDeadline("the worker exits", closed, left());
    URL.revokeObjectURL(url);
  }
}

test("checkSessions stores the usage when a short writer holds the lock", async () => {
  const run = await checkWithWriter(true);
  expect(run.thrown).toBe("none");
  expect(run.errs).not.toContain("database is locked");
  // The usage is stored in one write-first transaction; the old deferred one never was.
  expect(run.tx).toEqual({ deferred: 0, immediate: 1 });
  const got = rows(run.path);
  expect(got.count).toEqual([{ n: 2 }]);
  expect(got.session).toEqual([{ i: 10, r: 20, c: 30, o: 40 }]);
  expect(got.cards).toEqual([{ card_id: "A-1", i: 10, r: 20, c: 30, o: 40 }]);
}, 20_000);

test("checkSessions fails with a clear error when the writer outlasts the bound", async () => {
  const run = await checkWithWriter(false);
  expect(run.thrown).toMatch(/database is locked/);
  // The failed call stored no usage and made no second row.
  const got = rows(run.path);
  expect(got.count).toEqual([{ n: 2 }]);
  expect(got.session).toEqual([{ i: null, r: null, c: null, o: null }]);
  expect(got.cards).toEqual([{ card_id: "A-1", i: null, r: null, c: null, o: null }]);
}, 20_000);
