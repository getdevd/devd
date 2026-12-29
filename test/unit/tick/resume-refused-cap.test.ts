/** After 3 refused automatic resumes the tick resumes the session no more and opens one blocker. */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { ENDED_AT_ONCE } from "../../../src/sessions/startup.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SESSION = "00000000-0000-4000-8000-0000000000b7";
const MIN = 60_000;

class Refusing extends StubRunner {
  /** False: a resume works. */
  refuse = true;
  override async resume(s: Parameters<StubRunner["resume"]>[0]) {
    if (!this.refuse) return super.resume(s);
    return err<SessionError>({ kind: "resume-failed", detail: ENDED_AT_ONCE });
  }
}

async function capRig() {
  const dir = tempDir("devd-cap-");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const configPath = join(dir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      projects: { p: { repo } },
      machines: {
        hq: { slots: 4 },
        w1: {
          slots: 2,
          ssh: { host: "h", user: "u", key: "/k" },
          provider: { kind: "gce", project: "g", zone: "z", instance: "i", account: "a" },
          repos: { p: [dir] },
        },
      },
    }),
  );
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new Refusing();
  insertOpen(store, {
    session_id: SESSION,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: SESSION,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(SESSION, "running");
  /** The machine starts: one entry for each wake of the stopped VM. */
  const starts: string[] = [];
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: loaded.value.machines,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async (alias) => {
      starts.push(alias);
      return { ok: true, value: undefined };
    },
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async () => {
    // Past the backoff deadline, if there is one.
    const until = store.resumeBackoff(SESSION)?.until ?? 0;
    clock.advance(Math.max(MIN, until - clock.now() + 1_000));
    await produceRules("p", ctx);
  };
  // The Engineer waits on a command, is stopped, and the command ends: the stop is cleared.
  store.setWait(SESSION, "waiting for the thing", null, "command:verify");
  await pass();
  if (runner.stops.length !== 1) throw new Error("the Engineer was not stopped");
  const raw = new Database(join(dir, "d.db"));
  raw.run("UPDATE sessions SET machine = 'w1' WHERE session_id = ?", [SESSION]);
  raw.close();
  store.appendEvent("command.ok", { session: SESSION, card: "A-1", command: "verify", key: "k" });
  const held = () => store.eventsOfKind("tick.resume-held").map((e) => e.data.why);
  const blockers = () => store.listBlockers({ card: "A-1", all: true });
  return { store, clock, starts, pass, held, blockers, runner, life };
}

test("the third refusal stops the resumes: no wake, a hold and one blocker", async () => {
  const r = await capRig();
  r.store.recordResumeRefusal(SESSION, "the session did not resume: x");
  r.store.recordResumeRefusal(SESSION, "the session did not resume: x");
  // The pass that clears the stop, then the resume that the machine refuses.
  for (let i = 0; i < 3 && r.starts.length === 0; i++) await r.pass();
  expect(r.starts).toHaveLength(1);
  expect(r.store.resumeBackoff(SESSION)?.refusals).toBe(3);

  await r.pass();
  expect(r.starts).toHaveLength(1);
  expect(r.held()).toContain("resume-refused-cap");
  expect(r.blockers()).toHaveLength(1);
  expect(r.blockers()[0]?.detail).toContain("A-1");

  await r.pass();
  await r.pass();
  expect(r.starts).toHaveLength(1);
  expect(r.store.resumeBackoff(SESSION)?.refusals).toBe(3);
  expect(r.blockers()).toHaveLength(1);

  r.store.clearResumeBackoff(SESSION);
  await r.pass();
  expect(r.starts).toHaveLength(2);
  expect(r.store.resumeBackoff(SESSION)?.refusals).toBe(1);
});

// A resume by a person starts the count again.
test("a hand resume that works sets the refusals back to 0", async () => {
  const r = await capRig();
  for (let i = 0; i < 3; i++) r.store.recordResumeRefusal(SESSION, "the session did not resume: x");
  expect(r.store.resumeBackoff(SESSION)?.refusals).toBe(3);
  r.runner.refuse = false;
  const res = await resumeSession({ session: SESSION, message: "go on", env: {} }, r.life);
  expect(res.ok).toBe(true);
  expect(r.store.resumeBackoff(SESSION)).toBeNull();
});

test("a hand resume that is refused keeps the count", async () => {
  const r = await capRig();
  for (let i = 0; i < 3; i++) r.store.recordResumeRefusal(SESSION, "the session did not resume: x");
  const res = await resumeSession({ session: SESSION, message: "go on", env: {} }, r.life);
  expect(res.ok).toBe(false);
  expect(r.store.resumeBackoff(SESSION)?.refusals).toBe(3);
});
