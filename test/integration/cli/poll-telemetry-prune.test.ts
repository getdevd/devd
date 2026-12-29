/**
 * The poll's prune of stored `tick.timing` and `machine.busy` events: bounded batches, oldest
 * first, other events untouched, a concurrent writer never waits long, and a held write lock
 * ends the prune without stopping the poll.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storeCallTimes } from "../../../src/core/store-timing.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv, recordChild } from "../../helpers/env.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { logRecords } from "../../helpers/log-records.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { realClock, waitForFile } from "../../helpers/race.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const TELEMETRY = 25_000;
const OTHER = 1_000;

type Row = { id: number; kind: string; data: string };

/** A home whose store holds 25,000 telemetry events with 1,000 other events among them. */
function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
  );
  const path = join(home, ".devd", "devd.db");
  const opened = Store.open(path, new FakeClock(NOW));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.close();
  const db = new Database(path);
  const insert = db.query("INSERT INTO events (at, kind, data) VALUES ($at, $kind, $data)");
  db.transaction(() => {
    let other = 0;
    for (let i = 0; i < TELEMETRY; i++) {
      const kind = i % 2 === 0 ? "tick.timing" : "machine.busy";
      insert.run({ at: NOW - 1_000_000 + i, kind, data: JSON.stringify({ n: i }) });
      if (i % 25 === 24 && other < OTHER) {
        insert.run({ at: NOW, kind: "card.note", data: JSON.stringify({ other }) });
        other++;
      }
    }
  })();
  db.close();
  const rows = (): Row[] => {
    const d = new Database(path, { readonly: true });
    try {
      // The appender may hold the write lock for a moment.
      d.run("PRAGMA busy_timeout = 5000");
      return z
        .array(z.object({ id: z.number(), kind: z.string(), data: z.string() }))
        .parse(d.query("SELECT id, kind, data FROM events ORDER BY id").all());
    } finally {
      d.close();
    }
  };
  let errText = "";
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  const deps = (over: Partial<CliDeps> = {}): CliDeps => ({
    clock: new FakeClock(NOW),
    env: { HOME: home },
    cwd: "/nonexistent",
    out: () => {},
    err: (t) => {
      errText += t;
    },
    which: (c) => (c === "claude" ? "/bin/claude" : null),
    probe: fakeProbe(),
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    ...over,
  });
  const batches = () => storeCallTimes().get("deleteTelemetryEvents")?.calls ?? 0;
  const poll = async (over: Partial<CliDeps> = {}) => {
    const before = batches();
    const code = await main(["poll"], deps(over));
    return { code, batches: batches() - before };
  };
  const log = join(home, ".devd", "devd.log");
  return { home, path, rows, poll, log, err: () => errText };
}

const isTelemetry = (r: Row) => r.kind === "tick.timing" || r.kind === "machine.busy";

const restore: (() => void)[] = [];
afterEach(() => {
  for (const r of restore.splice(0)) r();
});

test("one poll deletes the 20,000 oldest telemetry rows in 10 batches, the next the rest; other events stay; a concurrent append stays under 1 s", async () => {
  const w = world();
  const start = w.rows();
  const telemetry = start.filter(isTelemetry).map((r) => r.id);
  const others = start.filter((r) => !isTelemetry(r));
  expect(telemetry).toHaveLength(TELEMETRY);
  expect(others).toHaveLength(OTHER);

  const dir = tempDir();
  const ready = join(dir, "ready");
  const stop = join(dir, "stop");
  const appender = run(
    {
      cmd: process.execPath,
      args: [
        join(REPO_ROOT, "test/integration/cli/hq-store-append.worker.ts"),
        w.home,
        ready,
        stop,
      ],
      purpose: "test: append through devd hq-store in a loop",
      // hygiene-allow real-deadline: bounds the appender child; the test stops it with a file.
      timeoutMs: 50_000,
      env: childEnv(w.home),
    },
    { clock: realClock, logger: new MemoryLogger(realClock), onSpawn: recordChild },
  );
  await waitForFile(ready, 30_000);

  const first = await w.poll();
  const afterFirst = w.rows();
  expect(first.batches).toBe(10);
  expect(afterFirst.filter(isTelemetry).map((r) => r.id)).toEqual(telemetry.slice(20_000));
  const second = await w.poll();
  writeFileSync(stop, "stop");
  const afterSecond = w.rows();
  expect(second.batches).toBe(3);
  expect(afterSecond.filter(isTelemetry)).toEqual([]);
  for (const rows of [afterFirst, afterSecond])
    expect(rows.filter((r) => r.kind === "card.note")).toEqual(others);
  expect(logRecords(w.log, "telemetry_prune").map((r) => r.deleted)).toEqual([20_000, 5_000]);

  const res = await appender;
  if (!res.ok) throw new Error(res.error.kind);
  const appended = z
    .object({ count: z.number(), maxMs: z.number(), failed: z.number() })
    .parse(JSON.parse(res.value.stdout));
  expect(appended.failed).toBe(0);
  expect(appended.count).toBeGreaterThan(1);
  expect(appended.maxMs).toBeLessThan(1_000);
  expect(w.rows().filter((r) => r.kind === "test.append")).toHaveLength(appended.count);
}, 60_000);

test("a write lock held past the busy timeout: the prune warns, deletes nothing, and the poll runs every later stage", async () => {
  const w = world();
  const start = w.rows();
  const holder = new Database(w.path);
  const proto = Store.prototype;
  const original = proto.deleteTelemetryEvents;
  let held = false;
  proto.deleteTelemetryEvents = function (this: Store, limit: number) {
    if (!held) {
      holder.run("BEGIN IMMEDIATE");
      held = true;
    }
    return original.call(this, limit);
  };
  const busy = process.env.DEVD_TEST_BUSY_MS;
  process.env.DEVD_TEST_BUSY_MS = "300";
  restore.push(() => {
    proto.deleteTelemetryEvents = original;
    if (busy === undefined) delete process.env.DEVD_TEST_BUSY_MS;
    else process.env.DEVD_TEST_BUSY_MS = busy;
    holder.close();
  });
  let errText = "";
  const polled = await w.poll({
    err: (t) => {
      errText += t;
      // The lock is freed once the prune has given up, so the later stages can write.
      if (t.includes("telemetry prune") && held) holder.run("COMMIT");
    },
  });
  expect(held).toBe(true);
  expect(polled.batches).toBe(1);
  expect(errText).toContain("devd poll: warning: telemetry prune: stopped after 0 rows");
  expect(w.rows().filter(isTelemetry)).toHaveLength(TELEMETRY);
  expect(w.rows().slice(0, start.length)).toEqual(start);
  expect(logRecords(w.log, "telemetry_prune")).toEqual([]);
  const stages = logRecords(w.log, "poll_stage").map((r) => r.stage);
  expect(stages).toContain("session prune");
  expect(stages).toContain("gate check");
  const s = Store.open(w.path, new FakeClock(NOW));
  if (!s.ok) throw new Error(s.error.kind);
  try {
    expect(s.value.eventsOfKind("sessions.prune-checked")).toHaveLength(1);
  } finally {
    s.value.close();
  }
}, 30_000);
