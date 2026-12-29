/**
 * The limit of failed rehearsals: three tries of one unchanged check, or nine tries in all.
 * A changed script gives a new try.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { newestRequest, recordResult } from "../../../src/pmv/rehearsal.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { rehearsals } from "../../../src/tick/rehearsal.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ENGINEER = "00000000-0000-4000-8000-000000000001";
const config = Config.parse({
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/repo", connection: "one" } },
});

function world() {
  const dir = tempDir("rehearsal-changed-");
  const opened = Store.open(join(dir, "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: ENGINEER,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p1",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: dir,
    status: "gone",
    started_at: 1_000,
  });
  return store;
}

/** Asks for a rehearsal of script version `v`, and stores a failed result for it unless `open`. */
function request(store: Store, v: number, ended: "SETUP" | "no-report" | "open") {
  // The event itself: the gate refuses a request for a check that holds an untold SETUP.
  store.appendEvent("rehearsal.requested", {
    card: "A-1",
    session: ENGINEER,
    checks: [{ n: 2, hash: "h", files: { "scripts/live.ts": `blob-${v}` } }],
    commits: [{ repo: null, commit: `c${v}` }],
    frame: "f",
  });
  const req = newestRequest(store, "A-1");
  if (req === null) throw new Error("no request");
  if (ended === "SETUP")
    recordResult(store, req, "report", "s", [
      { n: 2, verdict: "SETUP", evidence: "e", cause: "no key", untested: [] },
    ]);
  if (ended === "no-report") recordResult(store, req, "no-report", "s", []);
}

async function tick(store: Store): Promise<number> {
  let started = 0;
  await rehearsals({ store, config, failed: false, tally: newTally() }, "p1", async () => {
    started += 1;
    return true;
  });
  return started;
}

test("three SETUP results of three versions let a fourth version start", async () => {
  const store = world();
  for (const v of [1, 2, 3]) request(store, v, "SETUP");
  request(store, 4, "open");
  expect(await tick(store)).toBe(1);
  expect(store.listBlockers({ card: "A-1", all: true })).toEqual([]);
});

test("three SETUP results of one version stop the next request of it", async () => {
  const store = world();
  for (const _ of [1, 2, 3]) request(store, 1, "SETUP");
  request(store, 1, "open");
  expect(await tick(store)).toBe(0);
  expect(store.listBlockers({ card: "A-1", all: true })).toHaveLength(1);
  expect(store.listBlockers({ card: "A-1", all: true })[0]?.detail).toContain("3 rehearsals");
});

test("nine SETUP results of nine versions stop the next request", async () => {
  const store = world();
  for (let v = 1; v <= 9; v++) request(store, v, "SETUP");
  request(store, 10, "open");
  expect(await tick(store)).toBe(0);
  expect(store.listBlockers({ card: "A-1", all: true })).toHaveLength(1);
  expect(store.listBlockers({ card: "A-1", all: true })[0]?.detail).toContain("9 rehearsals");
});

test("a session with no report counts as a failed try of its version", async () => {
  const store = world();
  for (const _ of [1, 2, 3]) request(store, 1, "no-report");
  request(store, 1, "open");
  expect(await tick(store)).toBe(0);
  expect(store.listBlockers({ card: "A-1", all: true })).toHaveLength(1);
});
