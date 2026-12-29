import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { placeOfColumns } from "../../../src/core/session-state.ts";
import { type NewSession, type SessionRow, Store } from "../../../src/core/store.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import { placementOf } from "../../../src/sessions/spawn.ts";
import { fakeWorker } from "../../helpers/fake-worker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const one = { w1: { slots: 1, ssh, repos: { p1: ["/c1", "/c2"] } } };
const reachable = new Set(["w1"]);

function row(name: string, status: SessionRow["status"]): SessionRow {
  return {
    session_id: name,
    name,
    role: "engineer",
    card_id: name,
    project: "p1",
    machine: "w1",
    runtime: "r",
    handle: "h",
    cwd: `/c1/.devd/worktrees/${name}`,
    status,
    ...placeOfColumns(status, null),
    seq: 1,
    started_at: 1,
    resumed_at: null,
    final_usage_at: null,
    exit_reason: null,
    input_tokens: null,
    cache_read_tokens: null,
    cache_creation_tokens: null,
    output_tokens: null,
    blocks_in_row: 0,
    idle_since: null,
    auto_resumes: 0,
    nudges_in_attempt: 0,
    stopping_since: null,
    unreachable_error: null,
    power_state: null,
    last_activity_at: null,
    liveness: null,
    unreachable_since: null,
    unreachable_from: null,
  };
}

const place = (running: SessionRow[]) =>
  placeEngineer({ machines: one, project: "p1", running, reachable });

describe("a gone session holds no machine slot", () => {
  test("a machine with only a gone session has a free slot", () => {
    const placed = place([row("eng:A-1", "gone")]);
    expect(placed.ok && placed.value.machine).toBe("w1");
  });

  test("a machine with one running session is full and names it", () => {
    const placed = place([row("eng:A-1", "running")]);
    expect(placed.ok).toBe(false);
    if (!placed.ok) expect(placed.error).toContain("w1: full (eng:A-1)");
  });

  test("a waiting session holds the slot, and does not once gone", () => {
    expect(place([row("eng:A-1", "waiting-in-hook")]).ok).toBe(false);
    expect(place([row("eng:A-1", "gone")]).ok).toBe(true);
  });

  test("a gone session is not named when another one fills the machine", () => {
    const placed = place([row("eng:A-1", "gone"), row("eng:A-2", "running")]);
    expect(placed.ok).toBe(false);
    if (!placed.ok) expect(placed.error).toContain("w1: full (eng:A-2)");
  });
});

describe("devd spawn and the slots of a machine", () => {
  const fresh = (): Store => {
    const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(5_000));
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  };
  const stored = (n: number): NewSession => ({
    session_id: `00000000-0000-4000-8000-00000000000${n}`,
    name: `eng:A-${n}`,
    role: "engineer",
    card_id: `A-${n}`,
    project: "p1",
    machine: "w1",
    runtime: "claude",
    handle: `devd-session-${n}`,
    cwd: `/c1/.devd/worktrees/A-${n}`,
    status: "running",
    started_at: 7_000,
  });
  const spawn = (store: Store) =>
    placementOf({ project: "p1" }, { store, machines: one, worker: fakeWorker([]) }, reachable);

  test("a machine whose only session is gone accepts a spawn; a running one refuses", () => {
    const store = fresh();
    store.insertSession(stored(1));
    expect(spawn(store).ok).toBe(false);
    store.recordSessionExit(stored(1).session_id, null);
    const placed = spawn(store);
    expect(placed.ok && placed.value.machine).toBe("w1");
  });
});
