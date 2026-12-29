import { describe, expect, test } from "bun:test";
import { FakeClock } from "../../../src/core/clock.ts";
import { err, ok, type Result } from "../../../src/core/result.ts";
import { freshRead, PassReads } from "../../../src/remote/pass-reads.ts";
import type { SnapshotReply, WorkerCallError, WorkerClient } from "../../../src/remote/worker.ts";

const timeoutMs = 30_000;
const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";

type SnapshotOk = Extract<SnapshotReply, { result: "ok" }>;

/** A snapshot of one machine: each session running with the given pane text. */
function snapshotOf(panes: Record<string, string>, head = "h0"): SnapshotOk {
  return {
    result: "ok",
    lines: 200,
    sessions: Object.entries(panes).map(([id, text]) => ({
      session_id: id,
      name: `n-${id.slice(0, 2)}`,
      status: { result: "running", session_id: id, name: "n", handle: id, cwd: `/w/${id}` },
      activity: { result: "ok", session_id: id, quiet_s: 1, tool_running: false },
      idle: { result: "ok", session_id: id, idle_s: null },
      pane: { result: "ok", text },
      head,
    })),
    foreign: [],
    load1: 0.1,
    cores: 4,
    disk: { percent: 40, available_bytes: 1000 },
    verify_checked: ["A-1"],
    verify_live: ["A-1"],
  };
}

function client0(record: (line: string) => void): WorkerClient {
  const single = (verb: string) => async () => {
    record(`single ${verb}`);
    return err<WorkerCallError>({ kind: "not-run", detail: `single ${verb}` });
  };
  return {
    status: single("status"),
    activity: single("activity"),
    idle: single("idle"),
    usage: single("usage"),
    pane: single("pane"),
    buckets: single("buckets"),
    login: single("login"),
    start: single("start"),
    resume: single("resume"),
    stopUnit: single("stopUnit"),
    live: async (machine): ReturnType<WorkerClient["live"]> => {
      record(`live ${machine}`);
      return ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 });
    },
    stop: async (machine, id): ReturnType<WorkerClient["stop"]> => {
      record(`stop ${machine} ${id}`);
      return ok({ result: "stopped", session_id: id, name: "n" });
    },
    keys: async (machine): ReturnType<WorkerClient["keys"]> => {
      record(`keys ${machine}`);
      return ok({ result: "ok" });
    },
  };
}

/** A worker client that records each call as `<verb> <machine>`; the reads fail unless planted. */
function rig(
  answer: (machine: string, n: number) => Promise<Result<SnapshotReply, WorkerCallError>>,
) {
  const log: string[] = [];
  const asked = new Map<string, number>();
  const reads = new PassReads({
    fetch: (machine) => {
      const n = (asked.get(machine) ?? 0) + 1;
      asked.set(machine, n);
      log.push(`snapshot ${machine} ${n}`);
      return answer(machine, n);
    },
    timeoutMs,
  });
  const client = reads.wrap(client0((line) => log.push(line)));
  return { reads, client, log };
}

const paneText = async (client: WorkerClient, machine: string, id = S1, lines = 5) => {
  const res = await client.pane(machine, id, lines);
  return res.ok && res.value.result === "ok" ? res.value.text : null;
};

describe("PassReads: one snapshot per machine, asked at once", () => {
  test("three snapshots are all requested before the first answers", async () => {
    const clock = new FakeClock(0);
    const requested: string[] = [];
    const reads = new PassReads({
      fetch: (machine) =>
        new Promise((resolve) => {
          requested.push(machine);
          clock.timer(400, () => resolve(ok(snapshotOf({ [S1]: "x" }))));
        }),
      timeoutMs,
    });
    const done = reads.prefetch(["a", "b", "c"]);
    expect(requested).toEqual(["a", "b", "c"]);
    clock.advance(400);
    await done;
    expect(clock.now()).toBe(400);
    expect(reads.counts().snapshot_first).toBe(3);
    expect([...reads.firstReads().values()]).toEqual(["snapshot", "snapshot", "snapshot"]);
  });

  test("many reads of one machine make one snapshot", async () => {
    const r = rig(async () => ok(snapshotOf({ [S1]: "one\ntwo\nthree", [S2]: "y" })));
    expect(await paneText(r.client, "a", S1, 2)).toBe("two\nthree");
    expect((await r.client.status("a", S2)).ok).toBe(true);
    expect((await r.client.activity("a", S1)).ok).toBe(true);
    expect(r.log).toEqual(["snapshot a 1"]);
  });

  test("a styled pane read and an id the snapshot lacks are their own calls", async () => {
    const r = rig(async () => ok(snapshotOf({ [S1]: "x" })));
    await r.client.pane("a", S1, 5, true);
    await r.client.status("a", S2);
    expect(r.log).toEqual(["single pane", "snapshot a 1", "single status"]);
  });
});

describe("PassReads: a machine that gives no answer", () => {
  test("its reads fail, no snapshot is retried, and live is still its own call", async () => {
    const r = rig(async (machine) =>
      machine === "silent"
        ? err({ kind: "no-answer", detail: "timeout" })
        : ok(snapshotOf({ [S1]: "x" })),
    );
    await r.reads.prefetch(["silent", "b"]);
    const status = await r.client.status("silent", S1);
    expect(status.ok).toBe(false);
    expect((await r.client.status("silent", S1)).ok).toBe(false);
    expect((await r.client.status("b", S1)).ok).toBe(true);
    expect(r.log.filter((l) => l.startsWith("snapshot silent"))).toEqual(["snapshot silent 1"]);
    expect(r.log.some((l) => l.startsWith("single"))).toBe(false);
    await r.client.live("silent");
    expect(r.log).toContain("live silent");
    expect(r.reads.firstReads().get("silent")).toBe("no_answer");
  });
});

describe("PassReads: a write ends the snapshot", () => {
  test("the next ordinary read sends one replacement; live is asked again; others are left", async () => {
    let head = 0;
    const r = rig(async () => ok(snapshotOf({ [S1]: `pane-${head++}` })));
    await r.reads.prefetch(["a", "b"]);
    await r.client.live("a");
    await r.client.live("a");
    expect(r.log.filter((l) => l === "live a")).toHaveLength(1);
    await r.client.stop("a", S1);
    const after = await paneText(r.client, "a");
    expect(after).toBe("pane-2");
    await paneText(r.client, "a");
    expect(r.log.filter((l) => l.startsWith("snapshot a"))).toEqual([
      "snapshot a 1",
      "snapshot a 2",
    ]);
    expect(r.log.filter((l) => l.startsWith("snapshot b"))).toEqual(["snapshot b 1"]);
    await r.client.live("a");
    expect(r.log.filter((l) => l === "live a")).toHaveLength(2);
    const counts = r.reads.counts();
    expect(counts.snapshot_first).toBe(2);
    expect(counts.snapshot_after_write).toBe(1);
    expect(counts.live).toBe(2);
  });

  test("a snapshot sent before the write that answers after it is not used", async () => {
    const gates: ((v: Result<SnapshotReply, WorkerCallError>) => void)[] = [];
    const r = rig(
      () =>
        new Promise((resolve) => {
          gates.push(resolve);
        }),
    );
    const early = r.client.status("a", S1);
    await r.client.keys("a", S1, "Enter");
    const later = r.client.status("a", S1);
    expect(gates).toHaveLength(2);
    gates[0]?.(ok(snapshotOf({ [S1]: "stale" })));
    gates[1]?.(ok(snapshotOf({ [S1]: "fresh" })));
    await early;
    await later;
    expect(await paneText(r.client, "a")).toBe("fresh");
    expect(r.log.filter((l) => l.startsWith("snapshot a"))).toHaveLength(2);
  });
});

describe("PassReads: reads kept at their point", () => {
  test("a fresh read is its own call and its live is not shared", async () => {
    const r = rig(async () => ok(snapshotOf({ [S1]: "x" })));
    await r.client.live("a");
    await freshRead(async () => {
      await r.client.live("a");
      await r.client.status("a", S1);
    });
    expect(r.log).toEqual(["live a", "live a", "single status"]);
    // A live call after the fresh one is its own: neither earlier answer is reused.
    await r.client.live("a");
    expect(r.log.filter((l) => l === "live a")).toHaveLength(3);
    expect(r.reads.counts().kept).toBe(2);
    expect(r.reads.counts().live).toBe(2);
  });

  test("a worker that does not know the verb is read with single calls and one line names it", async () => {
    const named: string[] = [];
    const log: string[] = [];
    const reads = new PassReads({
      fetch: async () => err({ kind: "unknown-verb", detail: "old" }),
      timeoutMs: 1,
      onOlder: (m) => named.push(m),
    });
    const client = reads.wrap({
      ...client0((line) => log.push(line)),
      status: async (machine) => {
        log.push(`status ${machine}`);
        return err<WorkerCallError>({ kind: "not-run", detail: "x" });
      },
    });
    await client.status("old", S1);
    await client.status("old", S1);
    expect(named).toEqual(["old"]);
    expect(log).toEqual(["status old", "status old"]);
    expect(reads.counts().older_worker).toBe(2);
    expect(reads.firstReads().get("old")).toBe("older_worker");
  });
});
