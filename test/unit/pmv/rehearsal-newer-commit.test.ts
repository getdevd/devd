/**
 * A rehearsal request that has not started follows the newest commit of the Engineer, so the
 * commit it names is the one the rehearsal ref holds. A started rehearsal keeps its request.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

async function rehearsal() {
  const mod = await import("../../../src/pmv/rehearsal.ts").catch(() => null);
  expect(mod?.gateRehearsal).toBeDefined();
  if (mod === null) throw new Error("no rehearsal module");
  return mod;
}

const SESSION = "00000000-0000-4000-8000-000000000001";
const CHECK = { n: 2, hash: "h1", files: { "scripts/live.sh": "blob-1" } };

function store(): Store {
  const dir = tempDir("rehearsal-newer-");
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  opened.value.insertSession({
    session_id: SESSION,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  return opened.value;
}

const at = (commit: string) => ({
  card: "A-1",
  session: SESSION,
  checks: [CHECK],
  commits: [{ repo: null, commit }],
  frame: "frame-1",
});

test("a newer commit before the rehearsal started stores a second request", async () => {
  const { gateRehearsal, newestRequest, failedTries } = await rehearsal();
  const s = store();
  const first = gateRehearsal(s, at("c1"));
  expect(first.state).toBe("requested");
  const second = gateRehearsal(s, at("c2"));
  expect(second.state).toBe("requested");
  expect(s.eventsOfKind("rehearsal.requested")).toHaveLength(2);
  expect(newestRequest(s, "A-1")?.commits).toEqual([{ repo: null, commit: "c2" }]);
  expect(failedTries(s, "A-1", "frame-1", [CHECK]).all).toBe(0);
});

test("the same commit stores no second request", async () => {
  const { gateRehearsal, failedTries } = await rehearsal();
  const s = store();
  gateRehearsal(s, at("c1"));
  expect(gateRehearsal(s, at("c1")).state).toBe("pending");
  expect(s.eventsOfKind("rehearsal.requested")).toHaveLength(1);
  expect(failedTries(s, "A-1", "frame-1", [CHECK]).all).toBe(0);
});

test("a newer commit after the session started stores none, and CAN_RUN lets the review start", async () => {
  const { gateRehearsal, newestRequest, recordResult, failedTries } = await rehearsal();
  const s = store();
  gateRehearsal(s, at("c1"));
  const request = newestRequest(s, "A-1");
  if (request === null) throw new Error("no request");
  s.appendEvent("rehearsal.started", { card: "A-1", request: request.id, session: "v-1" });
  expect(gateRehearsal(s, at("c2")).state).toBe("pending");
  expect(s.eventsOfKind("rehearsal.requested")).toHaveLength(1);
  recordResult(s, request, "report", "v-1", [
    { n: 2, verdict: "CAN_RUN", evidence: "ran", untested: [], reached_end: true },
  ]);
  expect(gateRehearsal(s, at("c2")).state).toBe("ready");
  expect(failedTries(s, "A-1", "frame-1", [CHECK]).all).toBe(0);
});
