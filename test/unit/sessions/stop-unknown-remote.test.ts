import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { WorkerClient } from "../../../src/remote/worker.ts";
import { type LifecycleDeps, stopSession } from "../../../src/sessions/lifecycle.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { refusal } from "../../../src/sessions/spawn.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

type Status = Awaited<ReturnType<WorkerClient["status"]>>;
type Live = Awaited<ReturnType<WorkerClient["live"]>>;

const unknown: Status = ok({ result: "unknown", session_id: ID });
const live = (ids: string[]): Live =>
  ok({
    result: "ok",
    sessions: ids.map((session_id) => ({ session_id, name: "eng:A-1" })),
    foreign: [],
    load1: 0,
    cores: 4,
  });

function rig(status: Status, liveReply: Live) {
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(tempDir(), "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  store.insertSession({
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "vm1",
    runtime: "claude",
    handle: "h",
    cwd: "/r",
    status: "running",
    started_at: 1,
  });
  const calls: string[] = [];
  const stops: string[] = [];
  const nope = async (): Promise<never> => {
    throw new Error("unscripted worker verb");
  };
  const client: WorkerClient = {
    start: nope,
    usage: async () => ok({ result: "unknown", session_id: ID }),
    buckets: async () => ok({ result: "unknown", session_id: ID }),
    idle: nope,
    pane: nope,
    keys: nope,
    activity: nope,
    sweep: nope,
    stopUnit: nope,
    resume: nope,
    login: nope,
    status: async () => status,
    live: async (alias) => {
      calls.push(`live ${alias}`);
      return liveReply;
    },
    stop: async () => {
      stops.push("stop");
      return ok({ result: "stopped", session_id: ID, name: "eng:A-1" });
    },
  };
  const local = new StubRunner();
  const deps: LifecycleDeps = {
    store,
    runner: local,
    runnerFor: (machine) => runnerFor(machine, client, local),
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  const snapshot = () => JSON.stringify(store.getSession(ID));
  return { store, deps, calls, stops, snapshot };
}

const refused = async (r: ReturnType<typeof rig>) => {
  const before = r.snapshot();
  const res = await stopSession(ID, r.deps);
  expect(res.ok).toBe(false);
  expect(r.snapshot()).toBe(before);
  expect(r.stops).toEqual([]);
};

/** `refused` for an unknown status, where the stop must have asked the recorded machine. */
const refusedAfterLive = async (r: ReturnType<typeof rig>) => {
  await refused(r);
  expect(r.calls).toEqual(["live vm1"]);
};

describe("stopping a remote row whose status answers unknown", () => {
  test("a live listing without the session id ends the row as already gone", async () => {
    const r = rig(unknown, live([OTHER]));
    const res = await stopSession(ID, r.deps);
    expect(res.ok && res.value.alreadyGone).toBe(true);
    expect(r.calls).toEqual(["live vm1"]);
    const row = r.store.getSession(ID);
    expect(row?.status).toBe("gone");
    expect(row?.exit_reason).toBe("stop");
  });

  test("the spawn check for the card then finds no running Engineer", async () => {
    const r = rig(unknown, live([]));
    await stopSession(ID, r.deps);
    const running = r.store.listSessions().filter((s) => s.status !== "gone");
    expect(refusal({ role: "engineer", card: LinearId.parse("A-1") }, running)).toBeNull();
  });

  test("a listing that names the session id (socket only) refuses", async () => {
    await refusedAfterLive(rig(unknown, live([ID])));
  });

  test("a listing that names the session id (process only) refuses", async () => {
    await refusedAfterLive(rig(unknown, live([OTHER, ID])));
  });

  test("a failed live reply refuses", async () => {
    await refusedAfterLive(rig(unknown, ok({ result: "failed", reason: "tmux unreadable" })));
  });

  test("a live call error refuses", async () => {
    await refusedAfterLive(rig(unknown, err({ kind: "not-run", detail: "no route" })));
  });

  test("a live timeout refuses", async () => {
    await refusedAfterLive(
      rig(unknown, err({ kind: "no-answer", detail: "no answer within 30000 ms" })),
    );
  });

  test("a live reply that does not parse refuses", async () => {
    await refusedAfterLive(rig(unknown, err({ kind: "bad-reply", detail: "the reply is empty" })));
  });
});

describe("a genuine status failure on a remote row", () => {
  const failures: { kind: "no-answer" | "not-run" | "bad-reply"; detail: string }[] = [
    { kind: "no-answer", detail: "timeout" },
    { kind: "not-run", detail: "unreachable" },
    { kind: "bad-reply", detail: "garbage" },
  ];
  for (const error of failures) {
    test(`${error.kind} refuses and never calls live`, async () => {
      const r = rig(err(error), live([]));
      await refused(r);
      expect(r.calls).toEqual([]);
    });
  }
});
