import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { type LifecycleDeps, recoverFor, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { SessionRef, SessionSpec } from "../../../src/sessions/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** A gone Engineer and a live verifier of A-1, both named eng:A-1. */
function world(landed = true) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ claude_model: "m" }));
  const clock = new FakeClock(1_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const base = {
    name: "eng:A-1",
    card_id: "A-1",
    project: null,
    machine: "hq",
    runtime: "fake",
    cwd: tempDir(),
  };
  store.insertSession({
    ...base,
    role: "engineer",
    session_id: "e",
    handle: "e",
    status: "running",
    started_at: 1,
  });
  store.recordSessionExit("e", null);
  store.insertSession({
    ...base,
    name: "ver:A-1",
    role: "engineer",
    session_id: "v",
    handle: "v",
    status: "running",
    started_at: 2,
    verifier: true,
  });
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s",
    state_name: landed ? "In Review" : "In Progress",
    url: "",
    refreshed_at: clock.now(),
  });
  if (landed) store.recordLanding(CardId.parse("A-1"), "a".repeat(40));
  const runner = new StubRunner();
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    machines: { f: { slots: 2, ssh: { host: "h", user: "u", key: "/k" } } },
    ensure: async () => ok(undefined),
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  return { home, clock, store, runner, deps };
}

test("devd resume eng:<card> resumes the gone Engineer once, never the verifier", async () => {
  const w = world();
  const res = await resumeSession(
    {
      session: "eng:A-1",
      message: undefined,
      env: {},
      override: { actor: "manager", reason: "r" },
    },
    w.deps,
  );
  expect(res.ok).toBe(true);
  expect(w.runner.resumes).toEqual(["e"]);
  expect(w.store.getSession("v")?.resumed_at).toBeNull();
});

test("a message to eng:<card> is the Engineer's, and ver:<card> is the verifier's", () => {
  const w = world();
  const edit = w.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "eng:A-1",
    text: "edit",
  });
  const check = w.store.addMessage({
    kind: "owner-line",
    type: "message",
    from: "owner",
    to: "ver:A-1",
    text: "check",
  });
  expect(w.store.pendingMessages(["e", "eng:A-1"]).map((m) => m.id)).toEqual([edit]);
  expect(w.store.pendingMessages(["v", "ver:A-1"]).map((m) => m.id)).toEqual([check]);
});

async function cli(
  w: ReturnType<typeof world>,
  argv: string[],
  runner: () => StubRunner = () => w.runner,
) {
  let out = "";
  const deps: CliDeps = {
    clock: w.clock,
    env: { HOME: w.home },
    cwd: "/nonexistent",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      out += t;
    },
    which: () => null,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const code = await main(argv, deps);
  return { code, out };
}

test("the plain session table lists both rows with their roles", async () => {
  const w = world();
  w.store.close();
  const listed = await cli(w, ["sessions", "--cached"]);
  expect(listed.code).toBe(0);
  const out = listed.out;
  const lines = out.split("\n");
  const engineers = lines.filter((l) => l.startsWith("eng:A-1"));
  const verifiers = lines.filter((l) => l.startsWith("ver:A-1"));
  expect(engineers.some((l) => /\sengineer\s+gone\s/.test(l) && l.endsWith(" e"))).toBe(true);
  expect(verifiers.some((l) => /\sverifier\s+running\s/.test(l) && l.endsWith(" v"))).toBe(true);
});

test("devd tell eng:<card> is delivered by one Engineer resume carrying the request", async () => {
  const w = world(false);
  const firsts: [string, string][] = [];
  class Capture extends StubRunner {
    override async resume(s: SessionRef, spec?: SessionSpec) {
      firsts.push([s.sessionId, spec?.firstMessage ?? ""]);
      return super.resume(s);
    }
  }
  const runner = new Capture();
  const told = await cli(w, ["tell", "eng:A-1", "edit the greeting"], () => runner);
  expect(told.out).toBe("queued 1\n");
  expect(told.code).toBe(0);
  // The tick's recovery pass resumes the session that the message address names.
  expect(await recoverFor("eng:A-1", { ...w.deps, runner, runnerFor: () => runner }, {})).toEqual(
    [],
  );
  expect(runner.resumes).toEqual(["e"]);
  expect(firsts).toHaveLength(1);
  expect(firsts[0]?.[1].split("edit the greeting")).toHaveLength(2);
  expect(w.store.getSession("v")?.resumed_at).toBeNull();
  // The verifier reads no request: nothing is pending for its own addresses.
  expect(w.store.pendingMessages(["v", "ver:A-1"])).toEqual([]);
  // Nor in its full log, acknowledged messages included, and no recovery wake was recorded for it.
  expect(w.store.messagesOf(["v", "ver:A-1"])).toEqual([]);
  expect(firsts.filter(([id]) => id === "v")).toEqual([]);
});

test("devd tell ver:<card> queues the message for the verifier, not the Engineer", async () => {
  const w = world();
  const told = await cli(w, ["tell", "ver:A-1", "check the page"]);
  expect(told.code).toBe(0);
  const verifier = w.store.pendingMessages(["v", "ver:A-1"]);
  expect(verifier.map((m) => m.text)).toEqual(["check the page"]);
  expect(w.store.pendingMessages(["e", "eng:A-1"])).toEqual([]);
});
