/**
 * A TL that a person stopped holds the resumes of its project's Engineers. A TL that code
 * retired (actor devd or tick) does not. A null actor, as on an older stop, counts as a person.
 * The predicate and the resume rule of the tick are both read.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, projectStopHolds } from "../../../src/sessions/lifecycle.ts";
import type { SessionError } from "../../../src/sessions/runner.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const TL = "00000000-0000-4000-8000-0000000000a1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;

class Flaky extends StubRunner {
  override async resume() {
    return err<SessionError>({ kind: "resume-failed", detail: "boom" });
  }
}

/** A stopped Engineer of card A-1 whose wait is answered, and the TL of its project. */
async function world(tl: { actor: string | null } | "running") {
  const dir = tempDir("devd-psh-");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new Flaky();
  insertOpen(store, {
    session_id: ID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: ID,
    cwd: dir,
    status: "running",
    started_at: 1_000,
  });
  runner.status_.set(ID, "running");
  store.insertSession({
    session_id: TL,
    name: "tl:p",
    role: "tl",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: TL,
    cwd: dir,
    status: "running",
    started_at: 1,
  });
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
    refreshCard: async () => null,
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => await body(),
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
      httpGet: async () => ({ status: 200, body: "" }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async () => {
    clock.advance(MIN);
    await produceRules("p", ctx);
  };
  // The Engineer stops on an ask, the TL answers, and the TL then ends as the case says.
  const ask = store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:p",
    text: "which way?",
  });
  store.setWait(ID, "waiting for the thing", null, `reply:${ask}`);
  await pass();
  store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: "left",
    reply_to: ask,
  });
  if (tl !== "running") {
    store.recordSessionExit(TL, "stop");
    if (tl.actor !== null) store.recordStopOfGone(TL, tl.actor, "stop");
  }
  for (let i = 0; i < 3; i++) await pass();
  const eng = store.getSession(ID);
  if (eng === null) throw new Error("engineer row");
  const held = store.eventsOfKind("tick.resume-held").some((e) => e.data.why === "project-stopped");
  return { holds: projectStopHolds(eng, store), held };
}

describe("a TL that a person stopped holds its project", () => {
  for (const actor of ["owner", "00000000-0000-4000-8000-0000000000e2", null])
    test(`actor ${actor}: the predicate holds and the resume is held as project-stopped`, async () => {
      expect(await world({ actor })).toEqual({ holds: true, held: true });
    });
});

describe("a TL that code retired holds nothing", () => {
  for (const actor of ["devd", "tick"])
    test(`actor ${actor}: the predicate does not hold and the resume is not held as project-stopped`, async () => {
      expect(await world({ actor })).toEqual({ holds: false, held: false });
    });
  test("a running TL holds nothing", async () => {
    expect(await world("running")).toEqual({ holds: false, held: false });
  });
});
