import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { PassReads } from "../../../src/remote/pass-reads.ts";
import type { WorkerCallError, WorkerClient } from "../../../src/remote/worker.ts";
import { findGone, GONE_CONFIRM_MS } from "../../../src/sessions/gone-check.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const timeoutMs = 30_000;

/** A worker client whose single `status` read says `later`; the snapshot says the unit ended. */
function rig(later: "running" | "stopped") {
  const clock = new FakeClock(1_000_000);
  const log: string[] = [];
  const unused = async () => err<WorkerCallError>({ kind: "not-run", detail: "unused" });
  const client: WorkerClient = {
    activity: unused,
    idle: unused,
    usage: unused,
    buckets: unused,
    pane: unused,
    login: unused,
    start: unused,
    resume: unused,
    stop: unused,
    keys: unused,
    stopUnit: unused,
    live: unused,
    status: async (machine, id): ReturnType<WorkerClient["status"]> => {
      log.push(`status at ${clock.now()}`);
      return ok({ result: later, session_id: id, name: "n", handle: id, cwd: `/w/${machine}` });
    },
  };
  const reads = new PassReads({
    fetch: async (machine): ReturnType<NonNullable<WorkerClient["snapshot"]>> => {
      log.push(`snapshot ${machine} at ${clock.now()}`);
      return ok({
        result: "ok",
        lines: 200,
        sessions: [
          {
            session_id: ID,
            name: "n",
            status: { result: "stopped", session_id: ID, name: "n", handle: ID, cwd: "/w" },
          },
        ],
        foreign: [],
        load1: 0,
        cores: 1,
        disk: null,
        verify_checked: [],
        verify_live: [],
      });
    },
    timeoutMs,
  });
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "vm",
    runtime: "claude",
    handle: ID,
    cwd: "/w",
    status: "running",
    started_at: 5_000,
  });
  const row = opened.value.getSession(ID);
  if (row === null) throw new Error("no row");
  const runner = runnerFor("vm", reads.wrap(client), new StubRunner(), clock);
  return { clock, log, row, reads, runner };
}

describe("the gone check reads the first status from the snapshot", () => {
  test("the second read is its own call, GONE_CONFIRM_MS later, and a running answer keeps the row", async () => {
    const r = rig("running");
    const start = r.clock.now();
    const found = await findGone(
      [r.row],
      { runner: r.runner, clock: r.clock, logger: new MemoryLogger(r.clock) },
      65_000,
    );
    expect(found).toEqual({ ok: true, gone: [] });
    expect(r.log).toEqual([`snapshot vm at ${start}`, `status at ${start + GONE_CONFIRM_MS}`]);
    expect(r.reads.counts().kept).toBe(1);
  });

  test("an ended unit on both reads is gone", async () => {
    const r = rig("stopped");
    const found = await findGone(
      [r.row],
      { runner: r.runner, clock: r.clock, logger: new MemoryLogger(r.clock) },
      65_000,
    );
    expect(found.ok && found.gone.map((x) => x.session_id)).toEqual([ID]);
    expect(r.log.filter((l) => l.startsWith("status"))).toHaveLength(1);
  });
});
