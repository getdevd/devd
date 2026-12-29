/** A worker whose Claude login ended is left out of the placement until the login is back. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { unhealthyMachines } from "../../../src/machines/health.ts";
import { checkLogins } from "../../../src/poll/login-check.ts";
import { type SpawnDeps, spawnSession } from "../../../src/sessions/spawn.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { failedReply, fakeWorker, startedReply } from "../../helpers/fake-worker.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ssh = { host: "h", user: "u", key: "/k" };
const REFUSED =
  "devd spawn: refused, nothing was created: claude-login\n  claude-login: no claude.ai login\n    fix: claude auth login\n";

function setup(
  loggedOut: readonly string[] = [],
  beforeRefuse?: (store: Store) => void,
  refusal = REFUSED,
) {
  const clock = new FakeClock(5_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  for (const id of ["A-7", "A-8", "A-9"])
    store.saveCardText({
      card_id: LinearId.parse(id),
      connection: "c",
      title: "T",
      description: "## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\n",
      saved_at: 1,
    });
  const base = fakeWorker([(req) => startedReply({ session_id: req.attempt, name: "eng:A-9" })]);
  const out = new Set(loggedOut);
  const worker = {
    ...base,
    start: async (alias: string, req: Parameters<typeof base.start>[1]) => {
      if (!out.has(alias)) return base.start(alias, req);
      base.starts.push({ alias, req });
      beforeRefuse?.(store);
      return failedReply(refusal);
    },
  };
  const runner = new StubRunner();
  runner.start = async () => err({ kind: "start-failed", detail: "no local start expected" });
  const deps: SpawnDeps = {
    store,
    runner,
    clock,
    logger: new MemoryLogger(clock),
    lockDir: tempDir(),
    rolesDir: tempDir(),
    maxEngineers: 4,
    machines: {
      hq: { slots: 4, engineers: false },
      w1: { slots: 2, ssh, repos: { p1: ["/c1"] } },
      w2: { slots: 2, ssh, repos: { p1: ["/c1"] } },
    },
    version: TEST_VERSION,
    transport: { exec: async () => ran(0, TEST_VERSION) },
    worker,
  };
  const spawn = (card: string) =>
    spawnSession(
      {
        target: { role: "engineer", card: LinearId.parse(card) },
        prompt: undefined,
        cwd: tempDir(),
        env: {},
        repo: "/hq/repo",
        project: "p1",
      },
      deps,
    );
  return { store, spawn, base, out, clock, worker };
}

const flag = (store: Store, machine: string) => store.appendEvent("login.flag", { machine });
const lost = (store: Store, machine: string) =>
  unhealthyMachines(store, [machine]).get(machine) === "logged out";

function passOf(
  w: ReturnType<typeof setup>,
  login: (alias: string) => Promise<ReturnType<typeof ok<{ logged_in: boolean }>>>,
) {
  const worker = { ...w.base, login };
  const probe = fakeProbe({ claudeInstalled: async () => true, claudeLoggedIn: async () => true });
  return () =>
    checkLogins({
      store: w.store,
      clock: w.clock,
      config: { machines: { w1: { slots: 2 }, w2: { slots: 2 } } },
      machine: {
        clock: w.clock,
        logger: new MemoryLogger(w.clock),
        env: { PATH: "/bin" },
        which: () => "/bin/x",
        probe,
      },
      worker,
      lockDir: tempDir(),
      warn: () => {},
    });
}

const startedOn = (w: ReturnType<typeof setup>) => w.base.starts.map((s) => s.alias);
const ownerMessages = (store: Store) =>
  store.messagesOf(["em"]).filter((m) => m.message_kind === "login-missing");

test("a flagged worker is not placed on; a clear lets it be placed again", async () => {
  const w = setup();
  flag(w.store, "w1");
  expect(lost(w.store, "w1")).toBe(true);
  const r = await w.spawn("A-9");
  expect(r.ok).toBe(true);
  expect((await w.spawn("A-8")).ok).toBe(true);
  expect(startedOn(w)).toEqual(["w2", "w2"]);
  w.store.appendEvent("login.clear", { machine: "w1" });
  expect(lost(w.store, "w1")).toBe(false);
  // The same store: w1 has no session and w2 has two, so w1 is the one picked now.
  expect((await w.spawn("A-7")).ok).toBe(true);
  expect(startedOn(w)).toEqual(["w2", "w2", "w1"]);
});

test("a start refused with claude-login flags the worker once and tells the owner once", async () => {
  const w = setup(["w1"]);
  const first = await w.spawn("A-9");
  expect(first.ok).toBe(false);
  expect(startedOn(w)).toEqual(["w1"]);
  expect(w.store.eventsOfKind("login.flag").filter((e) => e.data.machine === "w1")).toHaveLength(1);
  expect(ownerMessages(w.store)).toHaveLength(1);
  // The next pass places the card on the other worker.
  expect((await w.spawn("A-9")).ok).toBe(true);
  expect(startedOn(w)).toEqual(["w1", "w2"]);
});

test("a flagged running worker is read on the next pass, and a good login clears it", async () => {
  const w = setup();
  flag(w.store, "w1");
  let loggedIn = false;
  const reads: string[] = [];
  const pass = passOf(w, async (alias) => {
    reads.push(alias);
    return ok({ logged_in: alias === "w2" || loggedIn });
  });
  await pass();
  reads.length = 0;
  w.clock.advance(60_000);
  await pass();
  expect(reads).toEqual(["w1"]);
  expect(lost(w.store, "w1")).toBe(true);
  loggedIn = true;
  w.clock.advance(60_000);
  await pass();
  expect(lost(w.store, "w1")).toBe(false);
  expect(w.store.eventsOfKind("login.clear").filter((e) => e.data.machine === "w1")).toHaveLength(
    1,
  );
});

test("a second refusal on a worker that is already flagged stores no more", async () => {
  // The hourly check flags w1 after the start was placed and before its refusal comes back.
  const w = setup(["w1"], (store) => {
    if (lost(store, "w1")) return;
    store.addMessageWithEvent(
      {
        kind: "login-missing",
        type: "message",
        from: "poll",
        to: "owner",
        text: "devd login: Claude login missing on w1: run claude auth login there",
      },
      { kind: "login.flag", data: { machine: "w1" } },
    );
  });
  expect((await w.spawn("A-9")).ok).toBe(false);
  expect(lost(w.store, "w1")).toBe(true);
  // The worker is flagged now, so a second spawn goes to w2.
  expect((await w.spawn("A-8")).ok).toBe(true);
  expect(startedOn(w)).toEqual(["w1", "w2"]);
  expect(w.store.eventsOfKind("login.flag")).toHaveLength(1);
  expect(ownerMessages(w.store)).toHaveLength(1);
});

test("a refusal that lists claude-login among other failed checks flags the worker", async () => {
  const two =
    "devd spawn: refused, nothing was created: claude-login, credentials-size\n  claude-login: no claude.ai login\n    fix: claude auth login\n  credentials-size: the credentials file is empty\n    fix: claude auth login\n";
  const w = setup(["w1"], undefined, two);
  expect((await w.spawn("A-9")).ok).toBe(false);
  expect(lost(w.store, "w1")).toBe(true);
  expect(ownerMessages(w.store)).toHaveLength(1);
  expect((await w.spawn("A-9")).ok).toBe(true);
  expect(startedOn(w)).toEqual(["w1", "w2"]);
});
