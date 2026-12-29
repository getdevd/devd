/**
 * Each stored fold built in 7 random chunks, each folded by its own process, gives the result
 * of today's code (test/helpers/fold-cases.ts) on the same 2,000 generated events.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { FOLD_CASES, type FoldCase, foldCaseEvents } from "../../helpers/fold-cases.ts";
import { insertRows, newStorePath, openStore, rng } from "../../helpers/fold-rows.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WORKER = join(import.meta.dir, "fold-processes.worker.ts");
// One worker: its start and one fold of at most 2,000 rows.
const WORKER_MS = 20_000;
const CHUNKS = 7;

/** Inserts the rows in 7 parts cut at random places; a new process folds after each part. */
async function foldByProcesses(c: FoldCase, seed: number): Promise<{ path: string; ref: string }> {
  const r = rng(seed);
  const rows = foldCaseEvents(c, r);
  const ref = newStorePath("ref.db");
  insertRows(ref, rows);
  const path = newStorePath();
  const cuts = new Set<number>();
  while (cuts.size < CHUNKS - 1) cuts.add(1 + Math.floor(r() * (rows.length - 1)));
  const edges = [0, ...[...cuts].sort((a, b) => a - b), rows.length];
  for (let i = 0; i + 1 < edges.length; i++) {
    insertRows(path, rows.slice(edges[i], edges[i + 1]));
    const out = await exec({
      cmd: process.execPath,
      args: [WORKER, "fold-def", path, c.def.name],
      purpose: `test: fold ${c.def.name}`,
      timeoutMs: WORKER_MS,
      env: childEnv(tempDir()),
      cwd: REPO_ROOT,
    });
    expect([c.def.name, out.exitCode, out.stderr]).toEqual([c.def.name, 0, ""]);
  }
  return { path, ref };
}

test("every fold folded in 7 chunks, a process each, gives today's result", async () => {
  const built = await Promise.all(
    FOLD_CASES.map((c, i) => foldByProcesses(c, 1_000 + i).then((p) => ({ c, ...p }))),
  );
  for (const { c, path, ref } of built) {
    const old = openStore(ref);
    const want = c.old(old);
    old.close();
    const store = openStore(path);
    const got = c.neu(store);
    store.close();
    expect([c.def.name, got]).toEqual([c.def.name, want]);
  }
}, 60_000);
