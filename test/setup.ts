/**
 * Preloaded before every test file (bunfig.toml). Bun evaluates a shared module once
 * per run, so a hook registered at a helper's top level applies only to the first file
 * that imports it; the hooks registered here apply to every test of every file.
 *
 * After each test, the temp dirs it made are removed. A test that leaves process.env or
 * the working directory changed fails, naming what changed, and both are put back, so
 * no test can leak that state into the tests and files after it.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, mock } from "bun:test";
import { accessSync, constants, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { setBareIdCompat } from "../src/core/card-namespaces.ts";
import { observedOfLooseName, stageOfLooseName } from "../src/core/card-stage.ts";
import { FakeClock } from "../src/core/clock.ts";
import { compressLater } from "../src/core/compress-later.ts";
import { runSync } from "../src/core/run.ts";
import { Store } from "../src/core/store.ts";
import * as realDisk from "../src/machines/disk.ts";
import { hostLoad } from "../src/machines/host-load.ts";
import { resetReachMemory } from "../src/remote/reach-record.ts";
import { hashSessionSecret } from "../src/sessions/secret.ts";
import { backupCompress } from "../src/tick/db-safety.ts";
import { strictStores } from "./helpers/scope.ts";
import { ensureTestHome, removeTestHome } from "./helpers/test-home.ts";
import { lastingTempDir, removeLastingTempDirs, removeTempDirs } from "./helpers/tmp.ts";
import { isStrictIdFile } from "./strict-ids.ts";

/**
 * A session row a test inserts gets the hash of the shared secret `test-secret`, unless the
 * test gives its own `secret_hash` (null included). A call with `DEVD_SESSION_SECRET` set to
 * `test-secret` is then accepted as that session.
 */
// Fixtures that predate the card keys keep bare ids; a file under a path of test/strict-ids.ts has keys.
setBareIdCompat(true);

const insertSession = Store.prototype.insertSession;
Store.prototype.insertSession = function (row, settings) {
  insertSession.call(this, { secret_hash: hashSessionSecret("test-secret"), ...row }, settings);
};

/**
 * A fixture that caches a tracker row ("the cache shows Done") also gives the card the stage
 * that state names, as the fixtures did when the cache was the only record of a stage. The row
 * is written straight into the file, so the fixture adds no `card.moved` event and no event
 * id moves. A tracker read through `src/trackers` writes the cache row too, but it never sets
 * a stage: the stored stage is the truth, and what the tracker shows is kept beside it.
 */
const storePaths = new WeakMap<Store, string>();
/** One raw connection for each store that a fixture seeds, closed with the store. */
const seedConnections = new WeakMap<Store, Database>();
const seedConnection = (store: Store, path: string): Database => {
  const known = seedConnections.get(store);
  if (known !== undefined) return known;
  const raw = new Database(path);
  raw.run("PRAGMA busy_timeout = 5000");
  seedConnections.set(store, raw);
  return raw;
};
const closeStore = Store.prototype.close;
Store.prototype.close = function () {
  seedConnections.get(this)?.close();
  seedConnections.delete(this);
  closeStore.call(this);
};
const upsertTrackerCard = Store.prototype.upsertTrackerCard;
Store.prototype.upsertTrackerCard = function (row) {
  upsertTrackerCard.call(this, row);
  const path = storePaths.get(this);
  if (path === undefined || (new Error().stack ?? "").includes("/src/trackers/")) return;
  const stage = stageOfLooseName(row.state_name);
  const observed = observedOfLooseName(row.state_name);
  const written = observed === "backlog" ? "backlog" : stage;
  const raw = seedConnection(this, path);
  raw
    .query(
      `INSERT INTO card_stage (card, stage, seq, set_at) VALUES ($card, $stage, 1, $at)
       ON CONFLICT (card) DO UPDATE SET stage = excluded.stage, seq = card_stage.seq + 1`,
    )
    .run({ card: row.linear_id, stage, at: row.refreshed_at });
  raw
    .query(
      `INSERT INTO card_tracker (card, written_stage, observed_stage, observed_at, drift)
       VALUES ($card, $written, $observed, $at, 0)
       ON CONFLICT (card) DO UPDATE SET written_stage = excluded.written_stage,
         observed_stage = excluded.observed_stage, observed_at = excluded.observed_at, drift = 0`,
    )
    .run({ card: row.linear_id, written, observed, at: row.refreshed_at });
};

/**
 * A new store file costs all its migrations (about 9 ms), and a run opens one for most
 * tests. The first fresh open of a file builds one migrated database through the real
 * open; the next fresh opens of the file start from a copy of it, and the real open then
 * finds it at the latest version. A test with open hooks gets the real fresh open.
 */
let template: string | null = null;
const openStore = Store.open.bind(Store);
Store.open = (path, clock, hooks = {}) => {
  const plain = hooks.beforeWritableOpen === undefined && hooks.openReader === undefined;
  if (plain && isAbsolute(path) && !existsSync(path)) {
    if (template === null) {
      const file = join(
        lastingTempDir("devd-store-template-", () => (template = null)),
        "t.db",
      );
      const built = openStore(file, new FakeClock());
      if (built.ok) built.value.close();
      template = file;
    }
    try {
      mkdirSync(dirname(path), { recursive: true });
      copyFileSync(template, path);
    } catch {
      // The real open reports a path it cannot use.
    }
  }
  const opened = openStore(path, clock, hooks);
  if (opened.ok) storePaths.set(opened.value, path);
  return opened;
};

/**
 * Every store commit is an fsync (`synchronous=FULL`), so a test that writes a few thousand
 * messages ran 3 s to 20 s by the speed of the disk under its temp folder. The temp folders of
 * the tests go to the memory disk when the host has one and the run set no folder of its own,
 * as the gate does with its tmpfs: the fsync cost no longer depends on the host disk.
 */
if ((process.env.TMPDIR ?? "") === "") {
  try {
    accessSync("/dev/shm", constants.W_OK);
    process.env.TMPDIR = "/dev/shm";
  } catch {
    // No memory disk: the system temp folder stays.
  }
}

/**
 * The tick pauses under 15 GiB of free space on the disk of its store, and the gate runs on a
 * 16 GiB tmpfs, so a tick that read the real disk did nothing once a run had used 1 GiB. A
 * guard call that gives no reading reads 1 TiB free instead, for every test. A test that gives
 * its own reading (`deps.tick.freeBytes`) keeps it.
 */
const TEST_FREE_BYTES = 2 ** 40;
// A copy taken before the mock, so the mock does not call itself.
const diskExports = { ...realDisk };
mock.module("../src/machines/disk.ts", () => ({
  ...diskExports,
  diskPause: (
    path: string,
    config: Parameters<typeof diskExports.diskPause>[1],
    read: (path: string) => number | null = () => TEST_FREE_BYTES,
  ) => diskExports.diskPause(path, config, read),
}));

/** A test run raises the host load itself: placement in a test must not depend on it. */
hostLoad.read = () => ({ load1: 0, cores: 1 });

/**
 * A backup job that outlives its test deletes files in the test's folder while the folder is
 * removed. In a test run the job runs to its end before `dbSafetyDaily` returns.
 */
backupCompress.run = (file) =>
  compressLater(file, { delaySeconds: 0, verify: true }, (cmd, o) => {
    runSync(cmd, { env: o.env, timeoutMs: 60_000 });
    return { unref() {} };
  });

// A `bun test` run under the read-only post-merge check must not have its own devd calls refused.
delete process.env.DEVD_READ_ONLY;

let env: Record<string, string | undefined> = {};
let cwd = "";

// `Bun.main` names the file that the running test belongs to, also in a run of many files in
// one process. A strict file gets the switch off; a file after it in the same process gets it
// back on. A file outside the list keeps whatever it set itself.
let strictRun = false;
function followFile(): void {
  const strict = isStrictIdFile(Bun.main);
  if (strict === strictRun) return;
  strictRun = strict;
  setBareIdCompat(!strict);
}
beforeEach(followFile);

beforeAll(() => {
  followFile();
  ensureTestHome();
  env = { ...process.env };
  cwd = process.cwd();
});

/** What the test changed, after putting process.env and the working directory back. */
function restore(): string[] {
  const problems: string[] = [];
  const names = new Set([...Object.keys(env), ...Object.keys(process.env)]);
  const changed = [...names].filter((n) => env[n] !== process.env[n]).sort();
  for (const name of changed) {
    const value = env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (changed.length > 0) problems.push(`process.env changed: ${changed.join(", ")}`);
  const now = process.cwd();
  if (now !== cwd) {
    process.chdir(cwd);
    problems.push(`the working directory changed from ${cwd} to ${now}`);
  }
  return problems;
}

afterEach(() => {
  resetReachMemory();
  removeTempDirs();
  const problems = restore();
  if (problems.length > 0) throw new Error(`the test leaked state: ${problems.join("; ")}`);
});

// A file's shared builds (a compiled binary, a template repo) end with the file.
afterAll(removeLastingTempDirs);
afterAll(removeTestHome);

/**
 * Fixtures model a world in which every card is in scope, so a store counts every card as in
 * scope. A test of the scope itself calls `strictScope(store)` (test/helpers/scope.ts) to get the
 * real check back.
 */
const inScope = Store.prototype.inScope;
Store.prototype.inScope = function (card, connection) {
  return strictStores.has(this) ? inScope.call(this, card, connection) : true;
};
const scopeAllows = Store.prototype.scopeAllows;
Store.prototype.scopeAllows = function (connection, item) {
  return strictStores.has(this) ? scopeAllows.call(this, connection, item) : true;
};
const ownsAllows = Store.prototype.ownsAllows;
Store.prototype.ownsAllows = function (owns, item) {
  return strictStores.has(this) ? ownsAllows.call(this, owns, item) : true;
};
