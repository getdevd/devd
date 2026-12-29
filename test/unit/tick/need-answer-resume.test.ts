/** A stopped Engineer whose need has a failing check resumes when the chief of staff answers the need blocker. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
import { resumeCleared } from "../../../src/tick/resume-cleared.ts";
import { produceRules } from "../../../src/tick/rules.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const T0 = 1_800_000_000_000;
const MIN = 60_000;

/** One running Engineer of card A-1; `pass` runs the rules of the project p once, a minute later. */
function world(
  opts: {
    version?: () => string;
    runner?: StubRunner;
    afterWake?: (w: { store: Store }) => void;
    rows?: object[];
  } = {},
) {
  const dir = tempDir("devd-level-");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      pmv_environment: { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" },
    }),
  );
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: { p: { repo } } }));
  const loaded = loadConfig(configPath);
  if (!loaded.ok) throw new Error("config");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = opts.runner ?? new StubRunner();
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
    started_at: T0,
  });
  runner.status_.set(ID, "running");
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: { hq: { slots: 4 } },
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => {
      const done = await body();
      opts.afterWake?.({ store });
      return done;
    },
    lockLost: null,
    store,
    life,
    version: "0.0.0",
    env: {},
    seams: {
      scan: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ rows: opts.rows ?? [] }),
        stderr: "",
      }),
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
      httpGet: async () => ({ status: 200, body: opts.version?.() ?? "no commit here" }),
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  const pass = async (minutes = 1) => {
    clock.advance(minutes * MIN);
    await produceRules("p", ctx);
  };
  const kinds = (kind: string) => store.eventsOfKind(kind);
  const stops = () => kinds("tick.wait-stop");
  /** The resumes of the session that carry the id of a stop. */
  const resumesOf = (stop: number) => kinds("session.resume").filter((e) => e.data.stop === stop);
  return { store, clock, runner, ctx, pass, kinds, stops, resumesOf, dir };
}

type World = ReturnType<typeof world>;

/** Adds a need whose check fails, holds the session for it and gives its blocker to the chief of staff. */
async function stoppedForNeed(w: World) {
  const need = addOwnerNeed(w.store, {
    card: "A-1",
    what: "the inputs file",
    env: null,
    machine: "hq",
    project: "p",
    by: ID,
    kind: "human-action",
    resource: "inputs",
    check: "test -f /nonexistent/inputs-ready",
  });
  const blocker = w.store.listBlockers().find((b) => b.cause === `owner-need.${need}`);
  if (blocker === undefined || !w.store.handBlockerToEm(blocker.id)) throw new Error("no blocker");
  w.store.setWait(ID, "an input only the owner gives", null, `need:${need}`);
  await w.pass();
  expect(w.runner.stops).toEqual([ID]);
  return blocker;
}

/** One `resumeCleared` pass; returns the messages that it sent. A resume ends its stop, as the real one does. */
async function resumePass(w: World): Promise<string[]> {
  const sent: string[] = [];
  w.clock.advance(MIN);
  await resumeCleared(w.ctx, "p", async (_c, _p, s, message) => {
    sent.push(message);
    w.store.appendEvent("session.resume", { session: s.session.session_id, stop: s.stop.id });
    w.store.markSessionResumed(s.session.session_id);
  });
  return sent;
}

describe("a need ends by the answer to its blocker", () => {
  test("an answered blocker resumes the session once, with the answer in the message", async () => {
    const w = world();
    const b = await stoppedForNeed(w);
    expect(await resumePass(w)).toEqual([]);
    expect(w.store.answerBlocker(b.id, "create the file yourself")).toBe(true);
    expect(w.store.closeBlocker(b.id, "answered", "em-answer")).toBe(true);
    const sent = await resumePass(w);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("create the file yourself");
    // Later passes send nothing more.
    expect(await resumePass(w)).toEqual([]);
    expect(await resumePass(w)).toEqual([]);
    expect(w.kinds("tick.stop-cleared")).toHaveLength(1);
    expect(w.kinds("tick.stop-cleared")[0]?.data.evidence).toContain(`blocker ${b.id}`);
  });

  test("an open blocker with no answer leaves the session stopped", async () => {
    const w = world();
    await stoppedForNeed(w);
    expect(await resumePass(w)).toEqual([]);
    expect(await resumePass(w)).toEqual([]);
    expect(w.kinds("tick.stop-cleared")).toEqual([]);
  });

  test("a blocker closed as card-ended leaves the session stopped", async () => {
    const w = world();
    const b = await stoppedForNeed(w);
    expect(w.store.closeBlocker(b.id, "the card ended", "card-ended")).toBe(true);
    expect(await resumePass(w)).toEqual([]);
    expect(w.kinds("tick.stop-cleared")).toEqual([]);
  });
});
