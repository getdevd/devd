/**
 * Stored folds across real processes: appends and folds side by side, a fold killed or
 * paused between its read and its write, a process of a lower fold version, and fold writes
 * while another process holds the write lock.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { decodeFoldState, encodeFoldState } from "../../../src/core/fold-state.parser.ts";
import { ALL_FOLDS } from "../../../src/core/folds/all.ts";
import { unsetKeysFold } from "../../../src/core/folds/unset-keys.ts";
import { Store } from "../../../src/core/store.ts";
import { foldRecords } from "../../../src/core/store-folds.ts";
import { exec, execHeld } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { realClock, waitForFile } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKER = join(import.meta.dir, "fold-processes.worker.ts");
const MAIN = join(REPO_ROOT, "src/cli/main.ts");
// One worker: its start and its work, at most 2,000 appends.
const WORKER_MS = 20_000;

const worker = (args: readonly string[], env: Record<string, string> = {}) => ({
  cmd: process.execPath,
  args: [WORKER, ...args],
  purpose: `test: fold worker ${args[0]}`,
  env: { ...childEnv(tempDir()), ...env },
  cwd: REPO_ROOT,
});

function open(path: string, busyTimeoutMs?: number): Store {
  const res = Store.open(path, realClock, busyTimeoutMs === undefined ? {} : { busyTimeoutMs });
  if (!res.ok) throw new Error(res.error.kind);
  return res.value;
}

/** The open unset-key connections by today's code: the reference. */
function reference(path: string): string[] {
  const store = open(path);
  const open_ = new Set<string>();
  for (const e of store.eventsOfKind("tick.error", "tick.key-clear")) {
    const c = e.data.connection;
    if (typeof c !== "string") continue;
    if (e.kind === "tick.key-clear") open_.delete(c);
    else open_.add(c);
  }
  store.close();
  return [...open_];
}

const Row = z.object({ version: z.number(), last_id: z.number(), state: z.string() });

function rowOf(path: string, name = unsetKeysFold.name) {
  const db = new Database(path, { readonly: true });
  const row = db.query("SELECT version, last_id, state FROM event_folds WHERE name = ?").get(name);
  const max = z
    .object({ id: z.number() })
    .parse(db.query("SELECT COALESCE(MAX(id), 0) AS id FROM events").get()).id;
  db.close();
  return { row: row === null ? null : Row.parse(row), max };
}

function newStore(rows = 0): string {
  const path = join(tempDir(), "devd.db");
  const store = open(path);
  for (let i = 0; i < rows; i++) store.appendEvent("tick.error", { connection: `seed-${i}` });
  store.close();
  return path;
}

const stateOf = (stdout: string) => z.array(z.string()).parse(JSON.parse(stdout.trim()));

test("two processes append 1,000 events each while a third folds after each commit", async () => {
  const path = newStore();
  const stop = join(tempDir(), "stop");
  const folder = execHeld({ ...worker(["fold-until", path, stop]), timeoutMs: WORKER_MS });
  const appends = await Promise.all([
    exec({ ...worker(["append", path, "a", "1000"]), timeoutMs: WORKER_MS }),
    exec({ ...worker(["append", path, "b", "1000"]), timeoutMs: WORKER_MS }),
  ]);
  for (const r of appends) expect([r.exitCode, r.stderr]).toEqual([0, ""]);
  writeFileSync(stop, "");
  const folded = await folder.done;
  expect([folded.exitCode, folded.stderr]).toEqual([0, ""]);
  const want = reference(path);
  // Each process leaves a third of its connections open.
  expect(want.length).toBeGreaterThan(600);
  expect(stateOf(folded.stdout)).toEqual(want);
  const { row, max } = rowOf(path);
  expect(row?.last_id).toBe(max);
  expect(decodeFoldState(row?.state ?? "")).toEqual(new Set(want));
}, 45_000);

test("a fold killed between read and write leaves a valid row, and the next call catches up", async () => {
  const path = newStore(5);
  const store = open(path);
  store.fold(unsetKeysFold);
  for (let i = 0; i < 5; i++) store.appendEvent("tick.key-clear", { connection: `seed-${i}` });
  store.close();
  const before = rowOf(path).row;
  const hold = tempDir();
  const held = execHeld({
    ...worker(["fold", path], { DEVD_TEST_FOLD_HOLD: hold }),
    timeoutMs: WORKER_MS,
  });
  await waitForFile(join(hold, "read"), WORKER_MS);
  await held.cancel();
  const after = rowOf(path);
  expect(after.row).toEqual(before);
  expect(() => decodeFoldState(after.row?.state ?? "")).not.toThrow();
  const again = open(path);
  expect([...again.fold(unsetKeysFold)]).toEqual(reference(path));
  again.close();
  expect(rowOf(path).row?.last_id).toBe(after.max);
}, 30_000);

test("a slower process paused after its read writes nothing over a newer row", async () => {
  const path = newStore(5);
  const hold = tempDir();
  const slow = execHeld({
    ...worker(["fold", path], { DEVD_TEST_FOLD_HOLD: hold }),
    timeoutMs: WORKER_MS,
  });
  await waitForFile(join(hold, "read"), WORKER_MS);
  const store = open(path);
  store.appendEvent("tick.key-clear", { connection: "seed-0" });
  store.fold(unsetKeysFold);
  store.close();
  const newer = rowOf(path).row;
  expect(newer?.last_id).toBe(6);
  writeFileSync(join(hold, "release"), "");
  const out = await slow.done;
  expect(out.exitCode).toBe(0);
  // The slow process returned the state of its own read: all five seeds open.
  expect(stateOf(out.stdout)).toHaveLength(5);
  expect(rowOf(path).row).toEqual(newer);
}, 30_000);

test("a process of a lower version leaves a higher-version row and returns the reference", async () => {
  const path = newStore(5);
  const store = open(path);
  store.appendEvent("tick.key-clear", { connection: "seed-1" });
  const higher = { ...unsetKeysFold, version: unsetKeysFold.version + 1 };
  store.fold(higher);
  store.appendEvent("tick.error", { connection: "late" });
  store.close();
  const stored = rowOf(path).row;
  expect(stored?.version).toBe(higher.version);
  const out = await exec({ ...worker(["fold", path]), timeoutMs: WORKER_MS });
  expect([out.exitCode, out.stderr]).toEqual([0, ""]);
  expect(stateOf(out.stdout)).toEqual(reference(path));
  expect(rowOf(path).row).toEqual(stored);
}, 30_000);

test("a fold paused between read and write holds no lock: a devd hq-store append commits", async () => {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ claude_model: "claude-opus-5-5" }));
  const path = join(dir, "devd.db");
  open(path).close();
  const hold = tempDir();
  const paused = execHeld({
    ...worker(["fold", path], { DEVD_TEST_FOLD_HOLD: hold }),
    timeoutMs: WORKER_MS,
  });
  await waitForFile(join(hold, "read"), WORKER_MS);
  const append = await exec({
    cmd: process.execPath,
    args: [MAIN, "hq-store", "appendEvent", '{"kind":"test.append","data":{"i":1}}'],
    purpose: "test: devd hq-store append",
    timeoutMs: WORKER_MS,
    env: childEnv(home),
    cwd: REPO_ROOT,
  });
  expect([append.exitCode, append.stderr]).toEqual([0, ""]);
  expect(JSON.parse(append.stdout)).toMatchObject({ ok: true });
  writeFileSync(join(hold, "release"), "");
  expect((await paused.done).exitCode).toBe(0);
}, 30_000);

test("with the write lock held elsewhere, five fold writes wait about 1 s in all and skip", async () => {
  const path = newStore();
  const folds = ALL_FOLDS.slice(0, 5);
  const setup = open(path);
  // Each of the five folds has a stored row and one new event to store.
  for (const def of folds) setup.fold(def);
  for (const def of folds) setup.appendEvent(def.kinds[0] ?? "", { connection: "x", machine: "m" });
  // The reference: each fold over every row of its kinds, in memory.
  const want = folds.map((def) => {
    const state = def.init();
    for (const e of setup.eventsOfKind(...def.kinds)) def.step(state, e);
    return encodeFoldState(def.encode(state));
  });
  setup.close();
  const rows = folds.map((def) => rowOf(path, def.name).row);

  // Opened first: the open's own migration check takes the write lock.
  const store = open(path, 3_000);
  const lock = tempDir();
  const holder = execHeld({ ...worker(["hold-lock", path, lock]), timeoutMs: WORKER_MS });
  await waitForFile(join(lock, "held"), WORKER_MS);
  const notes = foldRecords().notes.length;
  const start = realClock.now();
  const got = folds.map((def) => encodeFoldState(def.encode(store.fold(def))));
  const waited = realClock.now() - start;
  const skipped = foldRecords().notes.slice(notes);
  const appendStart = realClock.now();
  expect(() => store.appendEvent("test.after", {})).toThrow();
  const appendWaited = realClock.now() - appendStart;
  await holder.cancel();
  store.close();

  expect(got).toEqual(want);
  expect(waited).toBeGreaterThan(900);
  expect(waited).toBeLessThan(2_000);
  expect(skipped.map((n) => [n.kind, n.name])).toEqual(
    folds.map((def) => ["fold_write_skipped", def.name]),
  );
  expect(folds.map((def) => rowOf(path, def.name).row)).toEqual(rows);
  expect(appendWaited).toBeGreaterThan(2_900);
}, 30_000);
