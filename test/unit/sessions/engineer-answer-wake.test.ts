/** The TL's answer to an Engineer's ask wakes an idle Engineer in the same session. */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { type LifecycleDeps, recoverSessionsLocked } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const NOW = 100 * HOUR;

const ID = "00000000-0000-4000-8000-0000000000e1";

function setup(idle: boolean) {
  const clock = new FakeClock(NOW);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const typed: string[] = [];
  const runner = new StubRunner();
  runner.activity = async () => ok({ quiet_s: 1, tool_running: false });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
    waitsDir: tempDir(),
    typeInto: async (row, text, onSubmitted) => {
      // A pane that works takes no typing, as the real typing check refuses a busy pane.
      if (store.getSession(row.session_id)?.idle_since === null) return "pane is busy";
      typed.push(text);
      onSubmitted?.();
      return null;
    },
  };
  store.insertSession({
    session_id: ID,
    name: "eng:P-1",
    role: "engineer",
    card_id: "P-1",
    project: "P",
    machine: "hq",
    runtime: "claude",
    handle: "h",
    cwd: "/w",
    status: "running",
    started_at: NOW - 10 * HOUR,
  });
  store.setSessionSecretHash(ID, hashSessionSecret("test-secret"));
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("P-1"),
    state_id: "In Progress",
    state_name: "In Progress",
    title: "fixture",
    url: "",
    refreshed_at: NOW,
  });
  if (idle) store.setIdleSince(ID, NOW - 1000);
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:P",
    text: "which?",
  });
  const answer = store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:P",
    to: ID,
    text: "main",
    reply_to: ask,
  });
  const cli = (): CliDeps => ({
    clock,
    env: {
      HOME: home,
      DEVD_SESSION_SECRET: "test-secret",
      DEVD_SESSION_ID: ID,
      DEVD_ROLE: "engineer",
      DEVD_PROJECT: "P",
    },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => JSON.stringify({ session_id: ID }),
  });
  const tick = async () => {
    clock.advance(301_000);
    await recoverSessionsLocked(deps, {}, null, () => true, new Set(), true);
  };
  return { store, typed, answer, tick, cli };
}

const stillRunning = (t: ReturnType<typeof setup>) => {
  expect(t.store.getSession(ID)?.status).toBe("running");
  expect(t.store.eventsOfKind("session.resume")).toHaveLength(0);
};

test("an answer to an idle Engineer is typed into its session by one tick pass", async () => {
  const t = setup(true);
  await t.tick();
  expect(t.typed).toHaveLength(1);
  expect(t.typed[0]).toContain(String(t.answer));
  stillRunning(t);
  t.store.close();
});

test("an answer to a working Engineer is delivered after its turn end, with no resume", async () => {
  const t = setup(false);
  // The session works: no pointer is typed into its pane.
  await t.tick();
  expect(t.typed).toEqual([]);
  expect(t.store.getSession(ID)?.idle_since).toBeNull();
  // The turn ends: the Stop hook marks it idle, and the next tick pass delivers the answer.
  expect(await main(["hook", "Stop"], t.cli())).toBe(0);
  expect(t.store.getSession(ID)?.idle_since).not.toBeNull();
  await t.tick();
  expect(t.typed).toHaveLength(1);
  expect(t.typed[0]).toContain(String(t.answer));
  stillRunning(t);
  t.store.close();
});
