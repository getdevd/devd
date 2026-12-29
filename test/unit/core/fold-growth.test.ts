/**
 * The stored folds on a store with HQ's row counts, plus 10,000 more `card.move-pending`
 * rows and 10,000 more `tlwake:` acts: each state stays at most 1 MB, and a call that applies
 * 1,000 new events of its kinds takes at most 100 ms.
 */
import { expect, test } from "bun:test";
import { ALL_FOLDS } from "../../../src/core/folds/all.ts";
import {
  foldRow,
  insertRows,
  newStorePath,
  openStore,
  type RawEvent,
} from "../../helpers/fold-rows.ts";
import { HQ_FOLD_COUNTS, hqFoldRows } from "../../helpers/hq-fold-rows.ts";

const T0 = 1_800_000_000_000;
const MB = 1024 * 1024;

test("each fold state stays at most 1 MB, and 1,000 new events take at most 100 ms", () => {
  const path = newStorePath();
  const counts: Record<string, number> = {
    ...HQ_FOLD_COUNTS,
    "card.move-pending": (HQ_FOLD_COUNTS["card.move-pending"] ?? 0) + 10_000,
  };
  const rows: RawEvent[] = Object.keys(counts).flatMap((k) => hqFoldRows(k, counts[k] ?? 0, 0, T0));
  // The 10,000 more wakes, each a Backlog wake with its own key and attempt, ten minutes
  // apart: the largest state they can make at a rate the hour of the groom count sees.
  for (let i = 0; i < 10_000; i++) {
    const key = `tlwake:project-${i % 5}:MOX-${100_000 + i}:worker-${i % 6}`;
    const attempt = `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`;
    const at = T0 + 500_000 + i * 600_000;
    rows.push(["tick.act", { key, attempt, groom: true, card: `MOX-${100_000 + i}` }, at]);
  }
  // Interleave the kinds as on HQ, by a fixed shuffle of their order.
  rows.sort((a, b) => ((a[2] * 7919) % 10_007) - ((b[2] * 7919) % 10_007) || a[2] - b[2]);
  insertRows(path, rows);
  const store = openStore(path);
  for (const def of ALL_FOLDS) store.fold(def);
  const sizes: Record<string, number> = {};
  for (const def of ALL_FOLDS) {
    const state = foldRow(path, def.name)?.state;
    if (typeof state !== "string") throw new Error(`${def.name} stored no state`);
    sizes[def.name] = Buffer.byteLength(state);
  }
  for (const [name, bytes] of Object.entries(sizes))
    expect({ name, ok: bytes <= MB }).toEqual({ name, ok: true });

  const times: Record<string, number> = {};
  for (const [n, def] of ALL_FOLDS.entries()) {
    const fresh = def.kinds.flatMap((k, j) =>
      hqFoldRows(k, Math.ceil(1_000 / def.kinds.length), 1_000_000 + n * 10_000 + j * 2_000, T0),
    );
    insertRows(path, fresh.slice(0, 1_000));
    // Measure this synchronous fold on its own thread. Process CPU includes Bun
    // background threads and can fail this bound even when the fold is fast.
    const before = process.threadCpuUsage();
    store.fold(def);
    const used = process.threadCpuUsage(before);
    times[def.name] = (used.user + used.system) / 1000;
  }
  store.close();
  for (const [name, ms] of Object.entries(times))
    expect({ name, ok: ms <= 100 }).toEqual({ name, ok: true });
}, 30_000);
