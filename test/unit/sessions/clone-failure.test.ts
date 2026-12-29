/** A failed clone setup holds a machine out of placement for that project for 60 minutes. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { placeEngineer } from "../../../src/sessions/place.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const HOUR = 60 * 60 * 1000;

function open(clock: FakeClock): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

const machines = { a: { slots: 1, ssh }, b: { slots: 1, ssh } };
const place = (
  failures: ReadonlyMap<string, string>,
  project = "p",
  m: Parameters<typeof placeEngineer>[0]["machines"] = machines,
) =>
  placeEngineer({
    machines: m,
    project,
    running: [],
    reachable: new Set(["a", "b"]),
    cloneFailures: failures,
  });

test("a machine held for the project is no candidate; the other machine is picked", () => {
  const held = new Map([["a", "lint failed"]]);
  const placed = place(held);
  expect(placed.ok && placed.value.machine).toBe("b");
});

test("a machine with a listed clone is never held", () => {
  const listed = { a: { slots: 1, ssh, repos: { p: ["/c1"] } }, b: { slots: 1, ssh } };
  const placed = place(new Map([["a", "lint failed"]]), "p", listed);
  expect(placed.ok && placed.value.machine).toBe("a");
});

test("when every machine is held or full, the refusal names each pair with its error", () => {
  const held = new Map([
    ["a", "lint failed"],
    ["b", "disk full"],
  ]);
  const placed = place(held);
  expect(placed.ok).toBe(false);
  if (placed.ok) return;
  expect(placed.error).toContain("a: clone setup for p failed: lint failed");
  expect(placed.error).toContain("b: clone setup for p failed: disk full");
});

function harness(failOn: Set<string>) {
  const clock = new FakeClock(10 * HOUR);
  const store = open(clock);
  const transport: Transport = {
    async exec(_m, argv) {
      if (argv.join(" ") === "devd --version") return ran(0, TEST_VERSION);
      return argv[0] === "sh" ? ran(0, "/srv/u") : err({ kind: "invalid-request", detail: "?" });
    },
  };
  const runner = new StubRunner();
  runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
  const tried: string[] = [];
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    maxEngineers: 4,
    machines: { hq: { slots: 4, engineers: false }, w1: { slots: 2, ssh }, w2: { slots: 1, ssh } },
    transport,
    version: TEST_VERSION,
    worker: fakeWorker([
      (req) => startedReply({ session_id: req.attempt, name: "eng:A-2" }),
      (req) => startedReply({ session_id: req.attempt, name: "eng:A-3" }),
      (req) => startedReply({ session_id: req.attempt, name: "eng:A-4" }),
      (req) => startedReply({ session_id: req.attempt, name: "eng:A-5" }),
    ]),
    workerClone: async (req) => {
      tried.push(req.machine);
      return failOn.has(req.machine) ? err("lint failed") : ok(undefined);
    },
  };
  const spawn = (card: string, machine?: string, project = "p1") =>
    spawnSession(
      {
        target: { role: "engineer", card: LinearId.parse(card) },
        prompt: undefined,
        cwd: tempDir(),
        env: {},
        repo: "/hq/repo",
        project,
        ...(machine === undefined ? {} : { machine }),
      },
      deps,
    );
  return { spawn, tried, store, clock };
}

test("a failed setup holds the machine for 60 minutes, per project, and a named spawn clears it", async () => {
  const failOn = new Set(["w1"]);
  const { spawn, tried, clock } = harness(failOn);
  const first = await spawn("A-2");
  expect(first.ok).toBe(false);
  expect(tried).toEqual(["w1"]);
  const second = await spawn("A-2");
  expect(second.ok).toBe(true);
  expect(tried).toEqual(["w1", "w2"]);
  // w2 is now full: the refusal names the held pair with its error.
  const third = await spawn("A-3");
  expect(third.ok).toBe(false);
  expect(JSON.stringify(third)).toContain("w1: clone setup for p1 failed: ");
  expect(JSON.stringify(third)).toContain("lint failed");
  expect(tried).toEqual(["w1", "w2"]);
  // After 60 minutes the hold ends: w1 is tried again.
  clock.advance(HOUR + 1);
  await spawn("A-3");
  expect(tried).toEqual(["w1", "w2", "w1"]);
  // A spawn that names w1 still tries the setup; once it works the hold ends.
  failOn.clear();
  const named = await spawn("A-3", "w1");
  expect(named.ok).toBe(true);
  expect(tried).toEqual(["w1", "w2", "w1", "w1"]);
  const again = await spawn("A-4");
  expect(JSON.stringify(again)).not.toContain("clone setup for p1 failed");
});

test("the failure on one project does not hold the machine for another project", async () => {
  const { spawn, tried } = harness(new Set(["w1"]));
  await spawn("A-2");
  expect(tried).toEqual(["w1"]);
  const other = await spawn("A-2", undefined, "q1");
  expect(tried).toEqual(["w1", "w1"]);
  expect(other.ok).toBe(false);
});

test("a successful setup ends the hold at once, inside the 60 minutes", async () => {
  const failOn = new Set(["w1"]);
  const { spawn, tried } = harness(failOn);
  expect((await spawn("A-2")).ok).toBe(false);
  failOn.clear();
  expect((await spawn("A-3", "w1")).ok).toBe(true);
  // w2 takes the next one (fewest running); w2 is then full, so w1 is the only way left.
  expect((await spawn("A-4")).ok).toBe(true);
  expect((await spawn("A-5")).ok).toBe(true);
  expect(tried).toEqual(["w1", "w1", "w2", "w1"]);
});
