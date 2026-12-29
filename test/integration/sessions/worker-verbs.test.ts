import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "../../../src/cli/deps.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { err, ok } from "../../../src/core/result.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { workerClient } from "../../../src/remote/worker.ts";
import { GONE_CONFIRM_MS } from "../../../src/sessions/gone-check.ts";
import { runnerFor } from "../../../src/sessions/remote-runner.ts";
import { sessionsLock } from "../../../src/sessions/spawn.ts";
import { bucketTable } from "../../helpers/bucket-table.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { registerFixture } from "../../helpers/fixture-registration.ts";
import { fakeProbe } from "../../helpers/preflight.ts";
import { approveTrackerText, seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { A, B, setup } from "../../helpers/worker-setup.ts";

// Each worker start makes git children, each killed at its 60 s deadline.
setDefaultTimeout(4 * 12 * 60_000 + 30_000);

type S = Awaited<ReturnType<typeof setup>>;
type Run = Awaited<ReturnType<S["cli"]>>;

const RANDOM = "33333333-3333-4333-8333-333333333333";

/** The one JSON line a verb printed; anything else fails, and so does stderr on success. */
function reply(res: Run) {
  if (res.code === EXIT_OK) expect(res.err).toBe("");
  expect(res.out.endsWith("\n")).toBe(true);
  expect(res.out.slice(0, -1)).not.toContain("\n");
  return JSON.parse(res.out);
}

/** A verb call on a machine: its request is the one JSON object on stdin. */
const verb = (s: S, name: string, req: unknown = {}) =>
  s.cli(["worker", name], typeof req === "string" ? req : JSON.stringify(req));

/** A machine with `A` (card A-1) and `B` (card A-2) started. */
async function started() {
  const s = await setup();
  const starts: [string, string][] = [
    [A, "A-1"],
    [B, "A-2"],
  ];
  for (const [attempt, card] of starts) {
    const res = await s.start({ attempt, card });
    expect(res.code).toBe(EXIT_OK);
    expect(res.err).toBe("");
    s.inStore((st) => seedSpecState(st, card, "PASS"));
  }
  return s;
}

const rows = (s: S) => s.inStore((st) => st.listSessions());

/** Holds the sessions lock, never releasing it, for the length of `body`. */
async function withLockHeld(s: S, body: () => Promise<void>) {
  const held = await sessionsLock({ lockDir: s.lockDir, clock: s.clock });
  if (!held.ok) throw new Error(held.error);
  try {
    await body();
  } finally {
    held.value.release();
  }
}

describe.concurrent("worker verbs: requests", () => {
  const BAD: [string, string, (s: S) => unknown][] = [
    ["live", "not JSON", () => "not json"],
    ["live", "an unknown key", () => ({ extra: 1 })],
    ["status", "not JSON", () => "not json"],
    ["status", "an unknown key", () => ({ session_id: A, extra: 1 })],
    ["status", "a name for an id", () => ({ session_id: "eng:A-1" })],
    ["status", "no id", () => ({})],
    ["stop", "not JSON", () => "not json"],
    ["stop", "an unknown key", () => ({ session_id: A, extra: 1 })],
    ["stop", "a name for an id", () => ({ session_id: "eng:A-1" })],
    ["resume", "not JSON", () => "not json"],
    ["resume", "an unknown key", () => ({ session_id: A, message: "x", extra: 1 })],
    ["resume", "a name for an id", () => ({ session_id: "eng:A-1", message: "x" })],
    ["resume", "an empty message", () => ({ session_id: A, message: "" })],
    ["resume", "no message", () => ({ session_id: A })],
  ];

  test.each(BAD)("%s with %s is a usage error and changes nothing", async (name, _what, make) => {
    const s = await started();
    const before = rows(s);
    const specs = s.fake.specs.length;
    const res = await verb(s, name, make(s));
    expect(res.code).toBe(EXIT_USAGE);
    expect(reply(res).result).toBe("failed");
    expect(s.fake.stops).toEqual([]);
    expect(s.fake.resumes).toEqual([]);
    expect(s.fake.specs).toHaveLength(specs);
    expect(rows(s)).toEqual(before);
  });

  test.each([[["bogus"]], [["constructor"]], [["status", "extra-arg"]]])(
    "worker %p is an unknown command",
    async (argv) => {
      const s = await setup();
      const res = await s.cli(["worker", ...argv], "{}");
      expect(res.code).toBe(EXIT_USAGE);
      expect(res.err).toContain("devd worker: unknown command");
      expect(res.out).toBe("");
    },
  );

  test("the worker is not listed", async () => {
    const s = await setup();
    const bare = await s.cli([]);
    expect(bare.code).toBe(EXIT_USAGE);
    expect(bare.out).not.toContain("worker");
    expect(bare.err).not.toContain("worker");
  });

  test.each([["live"], ["status"], ["usage"], ["idle"], ["activity"], ["stop"], ["resume"]])(
    "%s parses its request before it reads the config or opens the store",
    async (name) => {
      const s = await setup();
      writeFileSync(join(s.home, ".devd", "config.json"), "this is not json");
      const res = await verb(s, name, "not json");
      expect(res.code).toBe(EXIT_USAGE);
      const failure = reply(res);
      expect(failure.result).toBe("failed");
      expect(failure.reason).toContain("the request is not JSON");
      expect(existsSync(join(s.home, ".devd", "devd.db"))).toBe(false);
    },
  );

  test("a good request with a broken config is a usage error", async () => {
    const s = await setup();
    writeFileSync(join(s.home, ".devd", "config.json"), "this is not json");
    const res = await verb(s, "live");
    expect(res.code).toBe(EXIT_USAGE);
    expect(reply(res).result).toBe("failed");
  });
});

describe.concurrent("worker status", () => {
  test("a running session is answered from its row", async () => {
    const s = await started();
    const res = await verb(s, "status", { session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(res.err).toBe("");
    const row = s.inStore((st) => st.getSession(A));
    expect(reply(res)).toEqual({
      result: "running",
      session_id: A,
      name: "eng:A-1",
      handle: row?.handle,
      cwd: s.worktree("A-1"),
    });
  });

  test("an ended unit is answered stopped and the row is left alone", async () => {
    const s = await started();
    s.fake.kill(A);
    const res = await verb(s, "status", { session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({
      result: "stopped",
      session_id: A,
      name: "eng:A-1",
      handle: s.inStore((st) => st.getSession(A))?.handle,
      cwd: s.worktree("A-1"),
    });
    expect(s.inStore((st) => st.getSession(A))?.status).toBe("running");
  });

  test("a status that cannot be read is a failure and the row is unchanged", async () => {
    const s = await started();
    const before = rows(s);
    s.fake.statusFails.add(A);
    const res = await verb(s, "status", { session_id: A });
    expect(res.code).toBe(EXIT_FAIL);
    const failure = reply(res);
    expect(failure.result).toBe("failed");
    expect(failure.reason).toContain("could not read the session status");
    expect(rows(s)).toEqual(before);
  });

  test("an id the store lacks is unknown", async () => {
    const s = await started();
    const res = await verb(s, "status", { session_id: RANDOM });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({ result: "unknown", session_id: RANDOM });
  });

  test("a gone row is stopped without asking the runner", async () => {
    const s = await started();
    reply(await verb(s, "stop", { session_id: A }));
    s.fake.statusFails.add(A);
    const res = await verb(s, "status", { session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res).result).toBe("stopped");
  });
});

const TOKENS = {
  input_tokens: 1,
  cache_read_tokens: 2,
  cache_creation_tokens: 3,
  output_tokens: 4,
};

// Serial on purpose: Bun reports a failed concurrent test as a crash, not as an assertion.
describe("worker usage and idle", () => {
  test.each([["usage"], ["idle"]])("%s refuses a bad request as status does", async (name) => {
    const s = await setup();
    const bad: [string, unknown][] = [
      ["not JSON", "not json"],
      ["an unknown key", { session_id: A, extra: 1 }],
      ["a name for an id", { session_id: "eng:A-1" }],
      ["no id", {}],
    ];
    for (const [what, req] of bad) {
      const res = await verb(s, name, req);
      expect([what, res.code]).toEqual([what, EXIT_USAGE]);
      expect([what, res.out]).toEqual([what, expect.stringContaining('"result":"failed"')]);
      expect(reply(res).result).toBe("failed");
    }
  });

  test("usage answers the runner's usage, null, unknown, and an error", async () => {
    const s = await started();
    const before = rows(s);
    s.fake.usage = async () => ok(TOKENS);
    const res = await verb(s, "usage", { session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(res.out).toBe(`${JSON.stringify({ result: "ok", session_id: A, usage: TOKENS })}\n`);
    s.fake.usage = async () => ok(null);
    const none = await verb(s, "usage", { session_id: A });
    expect(none.code).toBe(EXIT_OK);
    expect(reply(none)).toEqual({ result: "ok", session_id: A, usage: null });
    const unknown = await verb(s, "usage", { session_id: RANDOM });
    expect(unknown.code).toBe(EXIT_OK);
    expect(reply(unknown)).toEqual({ result: "unknown", session_id: RANDOM });
    s.fake.unreadable.add(A);
    s.fake.usage = FakeSessionRunner.prototype.usage;
    const failed = await verb(s, "usage", { session_id: A });
    expect(failed.code).toBe(EXIT_FAIL);
    expect(reply(failed).result).toBe("failed");
    expect(rows(s)).toEqual(before);
    // A gone row is still answered from its transcript.
    reply(await verb(s, "stop", { session_id: A }));
    s.fake.unreadable.delete(A);
    s.fake.usage = async () => ok(TOKENS);
    expect(reply(await verb(s, "usage", { session_id: A }))).toEqual({
      result: "ok",
      session_id: A,
      usage: TOKENS,
    });
  });

  test("idle answers the runner's seconds, null, unknown, and an error", async () => {
    const s = await started();
    const before = rows(s);
    s.fake.idle = async () => ok(42);
    const res = await verb(s, "idle", { session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(res.out).toBe(`${JSON.stringify({ result: "ok", session_id: A, idle_s: 42 })}\n`);
    s.fake.idle = async () => ok(null);
    expect(reply(await verb(s, "idle", { session_id: A }))).toEqual({
      result: "ok",
      session_id: A,
      idle_s: null,
    });
    const unknown = await verb(s, "idle", { session_id: RANDOM });
    expect(unknown.code).toBe(EXIT_OK);
    expect(reply(unknown)).toEqual({ result: "unknown", session_id: RANDOM });
    s.fake.idle = async () => err({ kind: "idle-failed", detail: "unreadable" });
    const failed = await verb(s, "idle", { session_id: A });
    expect(failed.code).toBe(EXIT_FAIL);
    expect(reply(failed).result).toBe("failed");
    expect(reply(failed).reason).toContain("unreadable");
    for (const bad of [-1, 1.5]) {
      s.fake.idle = async () => ok(bad);
      const res = await verb(s, "idle", { session_id: A });
      expect([bad, res.code]).toEqual([bad, EXIT_FAIL]);
      expect(reply(res).result).toBe("failed");
    }
    expect(rows(s)).toEqual(before);
  });
});

describe("worker activity", () => {
  test("refuses a bad request as status does", async () => {
    const s = await setup();
    for (const req of ["not json", { session_id: A, extra: 1 }, { session_id: "eng:A-1" }, {}]) {
      const res = await verb(s, "activity", req);
      expect(res.code).toBe(EXIT_USAGE);
      expect(reply(res).result).toBe("failed");
    }
  });

  test("answers the runner's quiet seconds and tool reading, unknown, and an error", async () => {
    const s = await started();
    const before = rows(s);
    s.fake.paneReading = { quiet_s: 301, tool_running: true };
    const res = await verb(s, "activity", { session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(res.out).toBe(
      `${JSON.stringify({ result: "ok", session_id: A, quiet_s: 301, tool_running: true })}\n`,
    );
    s.fake.paneReading = { quiet_s: 0, tool_running: null };
    expect(reply(await verb(s, "activity", { session_id: A }))).toEqual({
      result: "ok",
      session_id: A,
      quiet_s: 0,
      tool_running: null,
    });
    const unknown = await verb(s, "activity", { session_id: RANDOM });
    expect(unknown.code).toBe(EXIT_OK);
    expect(reply(unknown)).toEqual({ result: "unknown", session_id: RANDOM });
    s.fake.paneReading = "fails";
    const failed = await verb(s, "activity", { session_id: A });
    expect(failed.code).toBe(EXIT_FAIL);
    expect(reply(failed).result).toBe("failed");
    expect(reply(failed).reason).toContain("the pane cannot be read now");
    for (const bad of [-1, 1.5]) {
      s.fake.paneReading = { quiet_s: bad, tool_running: false };
      const invalid = await verb(s, "activity", { session_id: A });
      expect([bad, invalid.code]).toEqual([bad, EXIT_FAIL]);
    }
    expect(rows(s)).toEqual(before);
  });
});

describe.concurrent("worker live", () => {
  test("lists the running sessions in store order", async () => {
    const s = await started();
    const res = await verb(s, "live");
    expect(res.code).toBe(EXIT_OK);
    expect(res.err).toBe("");
    expect(reply(res)).toEqual({
      result: "ok",
      sessions: [
        { session_id: A, name: "eng:A-1" },
        { session_id: B, name: "eng:A-2" },
      ],
      foreign: [],
      load1: 0.1,
      cores: 4,
      box: { n: 2, cap: 9 },
    });
  });

  test("foreign and the load come from the machine, and an unreadable one fails the call", async () => {
    const s = await started();
    s.fake.onOutside = { foreign: [{ pid: 22, command: "claude --flag" }], load1: 2.5, cores: 8 };
    const body = reply(await verb(s, "live"));
    expect(body.foreign).toEqual([{ pid: 22, command: "claude --flag" }]);
    expect([body.load1, body.cores]).toEqual([2.5, 8]);
    s.fake.onOutside = "could not list the processes in /proc: boom";
    const res = await verb(s, "live");
    expect(res.code).toBe(EXIT_FAIL);
    expect(reply(res).result).toBe("failed");
    expect(reply(res).reason).toContain("boom");
  });

  test("a unit that ended is recorded as exited by the gone check and not listed", async () => {
    const s = await started();
    s.fake.kill(B);
    const res = await verb(s, "live");
    expect(reply(res)).toEqual({
      result: "ok",
      sessions: [{ session_id: A, name: "eng:A-1" }],
      foreign: [],
      load1: 0.1,
      cores: 4,
      box: { n: 2, cap: 9 },
    });
    const row = s.inStore((st) => st.getSession(B));
    expect(row?.status).toBe("gone");
    expect(row?.exit_reason).toBeNull();
    const exit = s
      .inStore((st) => st.eventsOfKind("session.exit"))
      .find((e) => e.data.session === B);
    expect(exit?.data.reason).toBe("worker.ts:gone-check");
  });

  test("a pass budget under 5 s writes nothing, and the next pass starts fresh", async () => {
    const s = await started();
    s.fake.kill(B);
    s.gone.budgetMs = GONE_CONFIRM_MS;
    const body = reply(await verb(s, "live"));
    expect(body.sessions.map((x: { session_id: string }) => x.session_id)).toEqual([A, B]);
    expect(s.inStore((st) => st.getSession(B))?.status).toBe("running");
    s.gone.budgetMs = undefined;
    reply(await verb(s, "live"));
    expect(s.inStore((st) => st.getSession(B))?.status).toBe("gone");
  });

  test("a stopped session is no longer listed", async () => {
    const s = await started();
    reply(await verb(s, "stop", { session_id: A }));
    reply(await verb(s, "stop", { session_id: B }));
    const res = await verb(s, "live");
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({
      result: "ok",
      sessions: [],
      foreign: [],
      load1: 0.1,
      cores: 4,
      box: { n: 0, cap: 9 },
    });
  });

  test("a status that cannot be read keeps its session listed and marks it unreachable", async () => {
    const s = await started();
    s.fake.statusFails.add(B);
    const res = await verb(s, "live");
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res).sessions.map((x: { session_id: string }) => x.session_id)).toEqual([A, B]);
    expect(s.inStore((st) => st.getSession(B))?.status).toBe("unreachable");
  });

  test("a row of another machine is not listed, not asked and not changed", async () => {
    const s = await started();
    const mine = s.inStore((st) => st.getSession(A));
    if (mine === null) throw new Error("no row");
    const other = "44444444-4444-4444-8444-444444444444";
    s.inStore((st) =>
      st.insertSession({
        session_id: other,
        name: "eng:A-9",
        role: "engineer",
        card_id: "A-9",
        project: "p1",
        machine: "m2",
        runtime: mine.runtime,
        handle: other,
        cwd: mine.cwd,
        status: "running",
        started_at: mine.started_at,
      }),
    );
    s.fake.statusFails.add(other);
    const before = s.inStore((st) => st.getSession(other));
    const res = await verb(s, "live");
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res).result).toBe("ok");
    expect(reply(res).sessions.map((x: { session_id: string }) => x.session_id)).toEqual([A, B]);
    expect(s.inStore((st) => st.getSession(other))).toEqual(before);
  });

  test("a session the machine shows without a row is listed", async () => {
    const found = "55555555-5555-4555-8555-555555555555";
    const bare = "66666666-6666-4666-8666-666666666666";
    const s = await setup();
    s.fake.onMachine = [
      { sessionId: found, name: "eng:A-7" },
      { sessionId: bare, name: null },
    ];
    const res = await verb(s, "live");
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({
      result: "ok",
      sessions: [
        { session_id: found, name: "eng:A-7" },
        { session_id: bare, name: `devd-${bare}` },
      ],
      foreign: [],
      load1: 0.1,
      cores: 4,
      box: { n: 0, cap: 9 },
    });
  });

  test("a session with a row and in the machine's own list is listed once, under its row's name", async () => {
    const s = await setup();
    s.fake.onMachine = [{ sessionId: A, name: "other-name" }];
    expect((await s.start({ attempt: A, card: "A-1" })).code).toBe(EXIT_OK);
    const res = await verb(s, "live");
    expect(reply(res)).toEqual({
      result: "ok",
      sessions: [{ session_id: A, name: "eng:A-1" }],
      foreign: [],
      load1: 0.1,
      cores: 4,
      box: { n: 1, cap: 9 },
    });
  });

  test("a machine listing that cannot be read fails the whole call", async () => {
    const s = await setup();
    s.fake.onMachine = "could not run tmux on the socket: boom";
    const res = await verb(s, "live");
    expect(res.code).toBe(EXIT_FAIL);
    const failure = reply(res);
    expect(failure.result).toBe("failed");
    expect(failure.reason).toContain("could not list the sessions the machine runs");
    expect(failure.reason).toContain("boom");
    expect(failure).not.toHaveProperty("sessions");
  });

  test("a sessions lock that is never released fails the call at the timeout", async () => {
    const s = await started();
    s.fake.kill(B);
    await withLockHeld(s, async () => {
      const res = await verb(s, "live");
      expect(res.code).toBe(EXIT_FAIL);
      const failure = reply(res);
      expect(failure.result).toBe("failed");
      expect(failure.reason).toContain("gave up after 120000 ms");
    });
    expect(s.inStore((st) => st.getSession(B))?.status).toBe("running");
  });
});

describe.concurrent("worker stop", () => {
  test("ends a live session and records reason stop", async () => {
    const s = await started();
    const res = await verb(s, "stop", { session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(res.err).toBe("");
    expect(reply(res)).toEqual({
      result: "stopped",
      session_id: A,
      name: "eng:A-1",
      warnings: [],
    });
    expect(s.fake.stops).toEqual([A]);
    const row = s.inStore((st) => st.getSession(A));
    expect(row?.status).toBe("gone");
    expect(row?.exit_reason).toBe("stop");
    const live = reply(await verb(s, "live"));
    expect(live.sessions.map((x: { session_id: string }) => x.session_id)).toEqual([B]);
  });

  test("a second stop is already-gone and calls the runner no more", async () => {
    const s = await started();
    reply(await verb(s, "stop", { session_id: A }));
    const res = await verb(s, "stop", { session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({ result: "already-gone", session_id: A, name: "eng:A-1" });
    expect(s.fake.stops).toEqual([A]);
  });

  test("a unit that had ended is recorded with no reason and not stopped", async () => {
    const s = await started();
    s.fake.kill(B);
    const res = await verb(s, "stop", { session_id: B });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res).result).toBe("already-gone");
    const row = s.inStore((st) => st.getSession(B));
    expect(row?.status).toBe("gone");
    expect(row?.exit_reason).toBeNull();
    expect(s.fake.stops).not.toContain(B);
  });

  test("a stop that fails leaves the row running", async () => {
    const s = await started();
    s.fake.failingStops = 1;
    const res = await verb(s, "stop", { session_id: A });
    expect(res.code).toBe(EXIT_FAIL);
    const failure = reply(res);
    expect(failure.result).toBe("failed");
    expect(failure.reason).toContain("the session did not stop");
    expect(s.inStore((st) => st.getSession(A))?.status).toBe("running");
  });

  test("an id the store lacks is unknown", async () => {
    const s = await started();
    const res = await verb(s, "stop", { session_id: RANDOM });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({ result: "unknown", session_id: RANDOM });
    expect(s.fake.stops).toEqual([]);
  });
});

// Not concurrent: Bun's JUnit report drops the assertion text of a concurrent test.
describe("worker resume with card text", () => {
  test("card text is saved before the resume runs; none leaves the saved text", async () => {
    const s = await started();
    const saved = () => s.inStore((st) => st.getCardText(LinearId.parse("A-1"), "one"));
    const seen: (string | undefined)[] = [];
    const real = s.fake.resume.bind(s.fake);
    s.fake.resume = (session, spec) => {
      seen.push(saved()?.description);
      return real(session, spec);
    };
    reply(await verb(s, "stop", { session_id: A }));
    const card_text = { connection: "one", title: "New title", description: "" };
    approveTrackerText(join(s.home, ".devd", "devd.db"), "A-1", "New title", "");
    const res = await verb(s, "resume", { session_id: A, message: "again", card_text });
    expect(reply(res).result).toBe("resumed");
    expect(seen).toEqual([""]);
    expect(saved()).toMatchObject({ title: "New title", description: "" });

    reply(await verb(s, "stop", { session_id: A }));
    const plain = await verb(s, "resume", { session_id: A, message: "again" });
    expect(reply(plain).result).toBe("resumed");
    expect(saved()).toMatchObject({ title: "New title", description: "" });
  });

  test("card text with no description is refused and nothing changes", async () => {
    const s = await started();
    reply(await verb(s, "stop", { session_id: A }));
    const before = s.inStore((st) => st.getCardText(LinearId.parse("A-1"), "one"));
    const res = await verb(s, "resume", {
      session_id: A,
      message: "again",
      card_text: { connection: "one", title: "Bad" },
    });
    expect(res.code).toBe(EXIT_USAGE);
    expect(reply(res).result).toBe("failed");
    expect(reply(res).reason).toContain("description");
    expect(s.fake.resumes).toEqual([]);
    expect(s.inStore((st) => st.getCardText(LinearId.parse("A-1"), "one"))).toEqual(before);
  });
});

describe("worker verifier authority", () => {
  test("both roles load the worker’s configured project staging settings", async () => {
    const s = await setup({ underSshd: () => true });
    const staging = { secret_file: "/worker/staging/sign-in", proof_tools: ["read-log"] };
    writeFileSync(
      join(s.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        projects: { p1: { repo: s.repo.dir, verifier_staging: staging } },
        hq: { host: "hq.invalid", user: "operator", key: "/unused/key" },
      }),
    );
    const client = workerClient({
      exec: async (_host, argv, opts) => {
        const result = await s.cli(argv.slice(1), opts.stdin);
        return ran(result.code, result.out, result.err);
      },
    });
    for (const verifier of [false, true]) {
      const attempt = verifier ? B : A;
      const start = StartRequest.parse(
        s.request({
          attempt,
          card: verifier ? "A-2" : "A-1",
          verifier: verifier ? true : undefined,
        }),
      );
      expect(await client.start("worker", start)).toMatchObject({
        ok: true,
        value: { result: "started" },
      });
      expect(s.fake.specs.at(-1)?.verifierStaging).toEqual(staging);
      expect((await verb(s, "stop", { session_id: attempt })).code).toBe(EXIT_OK);
      expect(await client.resume("worker", attempt, "again")).toMatchObject({
        ok: true,
        value: { result: "resumed" },
      });
      expect(s.fake.resumes.at(-1)?.spec.verifierStaging).toEqual(staging);
      expect((await verb(s, "stop", { session_id: attempt })).code).toBe(EXIT_OK);
    }

    const combined = StartRequest.parse(
      s.request({
        attempt: RANDOM,
        card: "A-3",
        verifier: true,
        tester: true,
        verifier_staging: true,
      }),
    );
    expect(await client.start("worker", combined)).toMatchObject({
      ok: true,
      value: { result: "started" },
    });
    expect(s.fake.specs.at(-1)?.verifierStaging).toBeUndefined();
    expect((await verb(s, "stop", { session_id: RANDOM })).code).toBe(EXIT_OK);
    expect(
      await verb(s, "resume", {
        session_id: RANDOM,
        message: "again",
        verifier_staging_project: "p1",
      }),
    ).toMatchObject({
      code: EXIT_OK,
    });
    expect(s.fake.resumes.at(-1)?.spec.target).toMatchObject({ tester: true, verifier: true });
    expect(s.fake.resumes.at(-1)?.spec.verifierStaging).toBeUndefined();
  });

  test("adoption refuses a destination row with a different Engineer role", async () => {
    const s = await setup();
    expect((await s.start()).code).toBe(EXIT_OK);
    expect((await verb(s, "stop", { session_id: A })).code).toBe(EXIT_OK);
    const previous = s.inStore((st) => st.getSession(A));
    if (previous === null) throw new Error("no destination session");
    const request = {
      session_id: A,
      name: previous.name,
      card: "A-1",
      project: "p1",
      handle: previous.handle,
      cwd: previous.cwd,
      started_at: previous.started_at,
    };
    const matched = await verb(s, "adopt", request);
    expect(matched.code).toBe(EXIT_OK);
    expect(reply(matched).result).toBe("already-known");
    const different = await verb(s, "adopt", { ...request, verifier: true });
    expect(different.code).toBe(EXIT_FAIL);
    expect(reply(different).reason).toContain("different Engineer role");
    expect(s.inStore((st) => st.getSession(A))).toEqual(previous);
  });
});

describe.concurrent("worker resume", () => {
  test("a configured worker starts and resumes without the launch callback", async () => {
    const worker = await setup({ underSshd: () => true });
    writeFileSync(
      join(worker.home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "claude-opus-5-5",
        projects: { p1: { repo: worker.repo.dir } },
        hq: { host: "hq.invalid", user: "operator", key: "/unused/key" },
      }),
    );
    expect(reply(await worker.start()).result).toBe("started");
    const placements = () =>
      worker.inStore((st) => st.eventsOfKind("worker.placed-by-headquarters"));
    expect(placements().map((e) => e.data.session)).toEqual([A]);
    expect((await verb(worker, "stop", { session_id: A })).code).toBe(EXIT_OK);
    expect(reply(await verb(worker, "resume", { session_id: A, message: "again" })).result).toBe(
      "resumed",
    );
    expect(placements().map((e) => e.data.session)).toEqual([A]);
  });

  test("continues a stopped session in its worktree with the message", async () => {
    const s = await started();
    reply(await verb(s, "stop", { session_id: A }));
    const res = await verb(s, "resume", { session_id: A, message: "again" });
    expect(res.code).toBe(EXIT_OK);
    expect(res.err).toBe("");
    expect(reply(res)).toEqual({
      result: "resumed",
      session_id: A,
      name: "eng:A-1",
      secret_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(s.fake.resumes).toHaveLength(1);
    const spec = s.fake.resumes[0]?.spec;
    expect(spec?.target).toEqual({ role: "engineer", card: LinearId.parse("A-1") });
    expect(spec?.cwd).toBe(s.worktree("A-1"));
    expect(spec?.firstMessage).toBe("again");
    const row = s.inStore((st) => st.getSession(A));
    expect(row?.status).toBe("running");
    expect(row?.resumed_at).not.toBeNull();
    expect(reply(await verb(s, "status", { session_id: A })).result).toBe("running");
    const live = reply(await verb(s, "live"));
    expect(live.sessions.map((x: { session_id: string }) => x.session_id)).toContain(A);
  });

  test("a live session answers already-running with its secret hash and nothing resumes", async () => {
    const s = await started();
    Object.assign(s.fake, { probeLive: async () => ok(true) });
    const hash = s.inStore((st) => st.sessionSecretHash(A));
    const res = await verb(s, "resume", { session_id: A, message: "again" });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({
      result: "already-running",
      session_id: A,
      name: "eng:A-1",
      secret_hash: hash,
    });
    expect(s.fake.resumes).toEqual([]);
    expect(s.inStore((st) => st.sessionSecretHash(A))).toBe(hash);
  });

  test.each([
    ["no strict probe", undefined],
    ["a probe that says not live", async () => ok(false)],
    ["a probe that fails", async () => err({ kind: "status-failed", detail: "unreadable" })],
  ])(
    "a running row with %s is refused as not gone and nothing resumes",
    async (_name, probeLive) => {
      const s = await started();
      Object.assign(s.fake, { probeLive });
      const res = await verb(s, "resume", { session_id: A, message: "again" });
      expect(res.code).toBe(EXIT_FAIL);
      const failure = reply(res);
      expect(failure.result).toBe("failed");
      expect(failure.reason).toContain("is not gone");
      expect(s.fake.resumes).toEqual([]);
    },
  );

  test("a resume repeated after a lost reply answers already-running with the new hash", async () => {
    const s = await started();
    Object.assign(s.fake, { probeLive: async () => ok(true) });
    reply(await verb(s, "stop", { session_id: A }));
    const first = reply(await verb(s, "resume", { session_id: A, message: "again" }));
    const again = await verb(s, "resume", { session_id: A, message: "again" });
    expect(reply(again)).toEqual({ ...first, result: "already-running" });
    expect(s.fake.resumes).toHaveLength(1);
  });

  test("a repeat that fails because the first call resumed the session answers already-running", async () => {
    const s = await started();
    reply(await verb(s, "stop", { session_id: A }));
    // The first call ends between this call's read of the row and its own resume.
    Object.assign(s.fake, {
      probeLive: async () => ok(true),
      resume: async () => {
        s.inStore((st) => st.markSessionResumed(A));
        return err({ kind: "resume-failed", detail: "the unit already exists" });
      },
    });
    const hash = s.inStore((st) => st.sessionSecretHash(A));
    const res = await verb(s, "resume", { session_id: A, message: "again" });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({
      result: "already-running",
      session_id: A,
      name: "eng:A-1",
      secret_hash: hash,
    });
  });

  test("a row that says running over an ended unit is recorded as exited, then resumed", async () => {
    const s = await started();
    s.fake.kill(B);
    const res = await verb(s, "resume", { session_id: B, message: "again" });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res).result).toBe("resumed");
    expect(s.fake.resumes.map((r) => r.session.sessionId)).toEqual([B]);
    expect(s.inStore((st) => st.getSession(B))?.exit_reason).toBeNull();
  });

  test("a resume that fails leaves the row gone", async () => {
    const s = await started();
    reply(await verb(s, "stop", { session_id: A }));
    s.fake.failingResumes = 1;
    const res = await verb(s, "resume", { session_id: A, message: "again" });
    expect(res.code).toBe(EXIT_FAIL);
    const failure = reply(res);
    expect(failure.result).toBe("failed");
    expect(failure.reason).toContain("the session did not resume");
    expect(s.inStore((st) => st.getSession(A))?.status).toBe("gone");
  });

  test("an id the store lacks is unknown", async () => {
    const s = await started();
    const res = await verb(s, "resume", { session_id: RANDOM, message: "again" });
    expect(res.code).toBe(EXIT_OK);
    expect(reply(res)).toEqual({ result: "unknown", session_id: RANDOM });
    expect(s.fake.resumes).toEqual([]);
  });
});

const TABLE = bucketTable((_n, i) => ({
  turns: i + 1,
  input_tokens: 10 * (i + 1),
  cache_read_tokens: 100 * (i + 1),
  cache_creation_tokens: 1000 * (i + 1),
  output_tokens: 10_000 * (i + 1),
}));

describe("worker buckets", () => {
  test("refuses a bad request as usage does, and answers the runner's table", async () => {
    const s = await setup();
    const started = await s.start({ attempt: A, card: "A-1" });
    expect(started.code).toBe(EXIT_OK);
    const verb = (req: unknown) =>
      s.cli(["worker", "buckets"], typeof req === "string" ? req : JSON.stringify(req));
    const bad: [string, unknown][] = [
      ["not JSON", "not json"],
      ["an unknown key", { session_id: A, extra: 1 }],
      ["a name for an id", { session_id: "eng:A-1" }],
      ["no id", {}],
    ];
    for (const [what, req] of bad) {
      const res = await verb(req);
      expect([what, res.code]).toEqual([what, EXIT_USAGE]);
      expect(JSON.parse(res.out).result).toBe("failed");
    }

    s.fake.buckets = async () => ok(TABLE);
    const res = await verb({ session_id: A });
    expect(res.code).toBe(EXIT_OK);
    expect(res.out).toBe(`${JSON.stringify({ result: "ok", session_id: A, buckets: TABLE })}\n`);

    s.fake.buckets = async () => ok(null);
    const none = await verb({ session_id: A });
    expect(none.code).toBe(EXIT_OK);
    expect(JSON.parse(none.out)).toEqual({ result: "ok", session_id: A, buckets: null });

    const unknown = await verb({ session_id: RANDOM });
    expect(unknown.code).toBe(EXIT_OK);
    expect(JSON.parse(unknown.out)).toEqual({ result: "unknown", session_id: RANDOM });

    s.fake.bucketsUnreadable.add(A);
    s.fake.buckets = FakeSessionRunner.prototype.buckets;
    const failed = await verb({ session_id: A });
    expect(failed.code).toBe(EXIT_FAIL);
    expect(JSON.parse(failed.out).result).toBe("failed");
  });
});

test("a gone isolated fixture row cannot impersonate discovery", async () => {
  const t = await setup();
  const id = "fixture-test-123";
  registerFixture(join(t.home, ".devd", "devd.db"), id, t.clock);
  const before = await t.cli(["worker", "live"], "{}");
  expect(before.code).toBe(0);
  expect(JSON.parse(before.out).sessions).toEqual([]);
  t.fake.onMachine = [{ sessionId: id, name: null }];
  const discovered = await t.cli(["worker", "live"], "{}");
  expect(discovered.code).toBe(0);
  expect(JSON.parse(discovered.out).sessions).toEqual([
    { session_id: id, name: `diagnostic:${id}` },
  ]);
  t.fake.onMachine = [];
  const after = await t.cli(["worker", "live"], "{}");
  expect(after.code).toBe(0);
  expect(JSON.parse(after.out).sessions).toEqual([]);
  const row = t.inStore((store) => store.getSession(id));
  expect(row?.status).toBe("gone");
  expect(row?.runtime).toBe("diagnostic-fixture");
});

describe("worker strict liveness", () => {
  test("the real worker route checks its own exact attempt and changes nothing", async () => {
    const s = await setup();
    s.inStore((st) =>
      st.insertSession({
        session_id: A,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        machine: "hq",
        runtime: "claude",
        handle: "unit-A",
        cwd: s.repo.dir,
        status: "running",
        started_at: s.clock.now(),
        secret_hash: "a".repeat(64),
      }),
    );
    const row = s.inStore((st) => st.getSession(A));
    if (row === null) throw new Error("missing fixture row");
    const calls: unknown[] = [];
    Object.assign(s.fake, {
      probeLive: async (ref: unknown, opts: unknown) => {
        calls.push({ ref, opts });
        return ok(true);
      },
    });
    const req = {
      session_id: A,
      name: row.name,
      runtime: row.runtime,
      handle: row.handle,
      attempt_hash: "a".repeat(64),
      timeout_ms: 500,
    };
    const before = rows(s);
    const first = await verb(s, "probe-live", req);
    expect(first.code).toBe(EXIT_OK);
    expect(reply(first)).toEqual({
      result: "ok",
      session_id: A,
      attempt_hash: req.attempt_hash,
      live: true,
    });
    expect(calls).toHaveLength(1);
    for (const over of [
      { session_id: RANDOM },
      { name: "tl:replacement" },
      { runtime: "unsupported" },
      { handle: "replacement" },
      { attempt_hash: req.attempt_hash + 1 },
    ]) {
      const bad = await verb(s, "probe-live", { ...req, ...over });
      expect(bad.code).not.toBe(EXIT_OK);
      expect(reply(bad).result).not.toBe("ok");
    }
    expect(calls).toHaveLength(1);
    expect(rows(s)).toEqual(before);
    expect(s.fake.stops).toEqual([]);
    expect(s.fake.resumes).toEqual([]);

    s.inStore((st) =>
      st.insertSession({
        session_id: B,
        name: "eng:foreign",
        role: row.role,
        card_id: row.card_id,
        project: row.project,
        machine: "another-machine",
        runtime: row.runtime,
        handle: row.handle,
        cwd: row.cwd,
        status: "running",
        started_at: row.started_at,
        secret_hash: req.attempt_hash,
      }),
    );
    const foreign = await verb(s, "probe-live", { ...req, session_id: B, name: "eng:foreign" });
    expect(foreign.code).not.toBe(EXIT_OK);
    expect(reply(foreign).result).toBe("failed");
    expect(calls).toHaveLength(1);

    // A concurrent lifecycle writer replaces the attempt while the probe is reading.
    // Its late positive must not describe the replacement as the requested attempt.
    Object.assign(s.fake, {
      probeLive: async () => {
        s.inStore((st) => {
          st.recordSessionExit(A, "stop");
          s.clock.advance(1);
          st.markSessionResumed(A);
        });
        return ok(true);
      },
    });
    const replaced = await verb(s, "probe-live", req);
    expect(replaced.code).not.toBe(EXIT_OK);
    expect(reply(replaced)).toMatchObject({
      result: "failed",
      reason: "strict probe expired or attempt changed",
    });
  });
});

test.each([true, false])(
  "Codex worker resume checks this attempt's hook (arrives: %s)",
  async (ack) => {
    const runner = new StubRunner();
    runner.probeLive = async () => ok(runner.status_.get(A) === "running");
    const s = await setup({
      runner: () => runner,
      probe: fakeProbe({
        claudeInstalled: async () => {
          throw new Error("Codex resume cannot depend on Claude");
        },
      }),
    });
    const firstHash = "a".repeat(64);
    const nativeId = crypto.randomUUID();
    s.inStore((st) => {
      st.insertSession({
        session_id: A,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p1",
        machine: "hq",
        runtime: "codex",
        handle: "unit-A",
        cwd: s.repo.dir,
        status: "running",
        started_at: s.clock.now(),
        secret_hash: firstHash,
        native_session_id: nativeId,
        launch_runner: "codex",
        launch_model: "codex-model",
        launch_provider: "openai",
      });
      expect(st.bindNativeSession(A, nativeId, firstHash, true)).toBe(true);
      st.recordSessionExit(A, "stop");
    });
    if (ack) {
      s.clock.onSleep = () =>
        s.inStore((st) => {
          const hash = st.sessionSecretHash(A);
          if (hash !== null && hash !== firstHash && st.bindNativeSession(A, nativeId, hash, true))
            s.clock.onSleep = null;
        });
    }
    const req = { session_id: A, message: "again" };
    const first = await verb(s, "resume", req);
    expect(first.code).toBe(ack ? EXIT_OK : EXIT_FAIL);
    const result = reply(first);
    expect(result.result).toBe(ack ? "resumed" : "failed");
    expect(result.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.secret_hash).not.toBe(firstHash);
    const repeat = await verb(s, "resume", req);
    expect(repeat.code).toBe(ack ? EXIT_OK : EXIT_FAIL);
    expect(reply(repeat)).toMatchObject({
      result: ack ? "already-running" : "failed",
      secret_hash: result.secret_hash,
    });
    expect(runner.resumes).toEqual([A]);
  },
);

test.each(["claude", "codex"])(
  "%s strict liveness goes through the real client and worker in a different HOME",
  async (runtime) => {
    const nativeId = runtime === "codex" ? crypto.randomUUID() : undefined;
    const { currentProbe, probeRefOf } = await import("../../../src/sessions/ref.ts");
    const worker = await setup();
    const caller = await setup();
    expect(worker.home).not.toBe(caller.home);
    worker.inStore((st) =>
      st.insertSession({
        session_id: A,
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        machine: "hq",
        runtime,
        ...(nativeId === undefined ? {} : { native_session_id: nativeId }),
        handle: "unit-A",
        cwd: worker.repo.dir,
        status: "running",
        started_at: worker.clock.now(),
        secret_hash: "a".repeat(64),
      }),
    );
    const workerBefore = rows(worker);
    caller.inStore((st) =>
      st.insertSession({
        session_id: A,
        name: "tl:p1",
        role: "tl",
        card_id: null,
        project: "p1",
        machine: "vm1",
        runtime: "remote",
        ...(nativeId === undefined ? {} : { launch_runner: "codex", native_session_id: nativeId }),
        handle: "unit-A",
        cwd: caller.repo.dir,
        status: "running",
        started_at: worker.clock.now() + 90_000,
        secret_hash: "a".repeat(64),
      }),
    );
    const callerBefore = rows(caller);
    const seen: unknown[] = [];
    Object.assign(worker.fake, { probeLive: async () => ok(true) });
    const client = workerClient({
      exec: async (machine, argv, opts) => {
        seen.push({ machine, argv, request: JSON.parse(opts.stdin ?? "{}") });
        const r = await worker.cli(argv.slice(1), opts.stdin);
        return ran(r.code, r.out, r.err);
      },
    });
    const local = new StubRunner();
    local.probeLive = async () => {
      throw new Error("no local fallback");
    };
    const runner = runnerFor("vm1", client, local, caller.clock, (ref) =>
      caller.inStore((st) => currentProbe(st, ref, "vm1")),
    );
    const row = caller.inStore((store) => store.getSession(A));
    if (row === null) throw new Error("missing coordinator session");
    const ref = caller.inStore((store) => probeRefOf(row, store));
    // hygiene-allow real-deadline: this runner uses the injected caller clock.
    expect(await runner.probeLive?.(ref, { timeoutMs: 500 })).toEqual(ok(true));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      machine: "vm1",
      argv: ["devd", "worker", "probe-live"],
      request: {
        session_id: A,
        runtime,
        attempt_hash: ref.attemptHash,
        timeout_ms: 500,
        ...(nativeId === undefined ? {} : { native_session_id: nativeId }),
      },
    });
    expect(
      // hygiene-allow real-deadline: this runner uses the injected caller clock.
      await runner.probeLive?.({ ...ref, attemptHash: "b".repeat(64) }, { timeoutMs: 500 }),
    ).toMatchObject({ ok: false });
    if (nativeId !== undefined) {
      const incorrect = await client.probeLive?.("vm1", {
        session_id: A,
        name: row.name,
        runtime: "codex",
        handle: row.handle,
        attempt_hash: "a".repeat(64),
        timeout_ms: 500,
        native_session_id: crypto.randomUUID(),
      });
      expect(incorrect).toMatchObject({ ok: true, value: { result: "failed" } });
    }
    expect(rows(worker)).toEqual(workerBefore);
    expect(rows(caller)).toEqual(callerBefore);
  },
);
