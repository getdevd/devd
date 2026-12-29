/**
 * Real `devd poll` processes on a store with HQ's row counts: the first, with no stored fold,
 * builds every fold and finishes every stage; the second, after 50 new events, reads at most
 * 1,000 event rows in all.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ALL_FOLDS } from "../../../src/core/folds/all.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { insertRows, type RawEvent } from "../../helpers/fold-rows.ts";
import { HQ_FOLD_COUNTS, hqFoldRows } from "../../helpers/hq-fold-rows.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const MAIN = join(REPO_ROOT, "src/cli/main.ts");
// One devd poll: its start and one pass over the HQ-sized store, the folds built.
const PROCESS_MS = 15_000;
const NEW_EVENTS = 50;

const devd = (home: string) => ({
  cmd: process.execPath,
  args: [MAIN, "poll"],
  purpose: "test: devd poll",
  env: childEnv(home),
  cwd: REPO_ROOT,
});

const LogLine = z.looseObject({ kind: z.string() });
const FoldLine = z.object({ kind: z.literal("fold"), name: z.string(), rebuilt: z.boolean() });
const EventsRead = z.object({ kind: z.literal("events_read"), total: z.number() });

function logLines(path: string) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => LogLine.parse(JSON.parse(l)));
}

function deferrals(path: string): number {
  const db = new Database(path, { readonly: true });
  const row = db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'poll.deferred'").get();
  db.close();
  return z.object({ n: z.number() }).parse(row).n;
}

test("the first poll builds every fold; the second reads at most 1,000 event rows", async () => {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      projects: { p1: { repo: "/r/o/p1" } },
      // The gate's tmpfs is near the 15 GiB default line: the real process must not pause.
      machines: { hq: { slots: 4, disk: { critical_free_gib: 1 } } },
    }),
  );
  const path = join(dir, "devd.db");
  const opened = Store.open(path, realClock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  // The rows end an hour ago: the tick.error window holds none, so the tick does not pause.
  const t0 = realClock.now() - 3_600_000 - 200_000;
  const rows: RawEvent[] = Object.entries(HQ_FOLD_COUNTS).flatMap(([kind, n]) =>
    hqFoldRows(kind, n, 0, t0),
  );
  rows.sort((a, b) => a[2] - b[2]);
  insertRows(path, rows);

  const first = await exec({ ...devd(home), timeoutMs: PROCESS_MS });
  expect([first.exitCode, first.stderr]).toEqual([0, ""]);
  const log = join(dir, "devd.log");
  const firstLines = logLines(log);
  const built = firstLines.filter((l) => l.kind === "fold").map((l) => FoldLine.parse(l));
  expect(built.map((f) => f.name).sort()).toEqual(ALL_FOLDS.map((f) => f.name).sort());
  expect(built.every((f) => f.rebuilt)).toBe(true);
  expect(firstLines.some((l) => l.kind === "poll_stage" && l.stage === "tick")).toBe(true);
  expect(deferrals(path)).toBe(0);

  const fresh: RawEvent[] = [];
  const kinds = [...new Set(ALL_FOLDS.flatMap((f) => f.kinds)), "tick.run", "card.done"];
  for (let i = 0; i < NEW_EVENTS; i++) {
    const kind = kinds[i % kinds.length] ?? "tick.run";
    fresh.push(...hqFoldRows(kind in HQ_FOLD_COUNTS ? kind : "session.resume", 1, 900_000 + i, t0));
  }
  insertRows(path, fresh);
  const second = await exec({ ...devd(home), timeoutMs: PROCESS_MS });
  expect([second.exitCode, second.stderr]).toEqual([0, ""]);
  const secondLines = logLines(log).slice(firstLines.length);
  const reads = secondLines.filter((l) => l.kind === "events_read").map((l) => EventsRead.parse(l));
  expect(reads).toHaveLength(1);
  expect(reads[0]?.total).toBeLessThanOrEqual(1_000);
  const again = secondLines.filter((l) => l.kind === "fold").map((l) => FoldLine.parse(l));
  expect(again.some((f) => f.rebuilt)).toBe(false);
  expect(deferrals(path)).toBe(0);
}, 40_000);
