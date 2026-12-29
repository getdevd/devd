/**
 * One process of the stored-fold tests. argv: <mode> <db path> [args]. Modes:
 *   append <db> <tag> <count>    appends `count` unset-key events, each in its own commit
 *   fold-until <db> <stop file>  folds after each new commit until the stop file exists, then
 *                                once more, and prints the final state
 *   fold <db>                    folds once and prints the state (DEVD_TEST_FOLD_HOLD may hold it)
 *   fold-def <db> <name>         folds the stored fold of that name once
 *   hold-lock <db> <dir>         takes the write lock, writes <dir>/held, and holds it until killed
 */
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_FOLDS } from "../../../src/core/folds/all.ts";
import { unsetKeysFold } from "../../../src/core/folds/unset-keys.ts";
import { Store } from "../../../src/core/store.ts";
import { parkUntilKilled, realClock } from "../../helpers/race.ts";

const [mode, path, a, b] = Bun.argv.slice(2);
if (mode === undefined || path === undefined) {
  console.error("usage: fold-processes.worker.ts <mode> <db> [args]");
  process.exit(2);
}

function open(): Store {
  const res = Store.open(path ?? "", realClock);
  if (!res.ok) {
    console.error(res.error.kind);
    process.exit(1);
  }
  return res.value;
}

const print = (state: Set<string>) => console.log(JSON.stringify([...state]));

if (mode === "append") {
  const store = open();
  for (let i = 0; i < Number(b); i++) {
    // Reports, a clear of an earlier report, and a row of another kind.
    const kind = i % 3 === 2 ? "tick.key-clear" : "tick.error";
    store.appendEvent(kind, { connection: `${a}-${i % 3 === 2 ? i - 2 : i}` });
    if (i % 5 === 0) store.appendEvent("tick.run", { project: "p" });
  }
  store.close();
} else if (mode === "fold-until") {
  const store = open();
  const stop = a ?? "";
  for (;;) {
    const done = existsSync(stop);
    store.fold(unsetKeysFold);
    if (done) break;
  }
  print(store.fold(unsetKeysFold));
  store.close();
} else if (mode === "fold") {
  const store = open();
  print(store.fold(unsetKeysFold));
  store.close();
} else if (mode === "fold-def") {
  const def = ALL_FOLDS.find((f) => f.name === a);
  if (def === undefined) {
    console.error(`no fold ${a}`);
    process.exit(2);
  }
  const store = open();
  store.fold(def);
  store.close();
} else if (mode === "hold-lock") {
  const db = new Database(path);
  db.run("BEGIN IMMEDIATE");
  db.run("INSERT INTO events (at, kind, data) VALUES (0, 'test.held', '{}')");
  writeFileSync(join(a ?? "", "held"), "");
  // The lock goes with the process when the test kills it; until then the handle is kept
  // reachable, so no collection closes it.
  Reflect.set(globalThis, "heldDb", db);
  parkUntilKilled();
} else {
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}
