/** A stopped Engineer whose wait for a reply is over resumes also when its card is In Review. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../../src/tick/pass.ts";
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

/** Moves A-1 to In Review, as `devd ship` does. */
function inReview(w: World) {
  expect(w.store.setCardStage("A-1", w.store.cardStage("A-1"), "in_review", "test").changed).toBe(
    true,
  );
}

/** Stops the Engineer for a reply to its own ask and returns the id of the ask. */
async function stopForReply(w: World): Promise<number> {
  const ask = w.store.addMessage({
    kind: "session-ask",
    type: "ask",
    from: ID,
    to: "tl:p",
    text: "which way?",
  });
  w.store.setWait(ID, "waiting for a reply", null, `reply:${ask}`);
  await w.pass();
  expect(w.runner.stops).toEqual([ID]);
  return ask;
}

const reply = (w: World, ask: number) =>
  w.store.addMessage({
    kind: "session-answer",
    type: "message",
    from: "tl:p",
    to: ID,
    text: "left",
    reply_to: ask,
  });

describe("a card In Review and a stated wait for a reply", () => {
  test("the reply resumes the Engineer once and no resume is held", async () => {
    const w = world();
    inReview(w);
    const ask = await stopForReply(w);
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    reply(w, ask);
    await w.pass();
    expect(w.runner.resumes).toEqual([ID]);
    expect(w.kinds("tick.resume-held")).toEqual([]);
    await w.pass();
    await w.pass();
    expect(w.runner.resumes).toEqual([ID]);
    expect(w.kinds("tick.resume-held")).toEqual([]);
  });

  test("an Engineer that ended its turn with no stated wait is not resumed", async () => {
    const w = world({
      rows: [{ card_id: "A-1", machine: "hq", attention: "gone", exit_reason: null }],
    });
    inReview(w);
    w.store.recordSessionExit(ID, null);
    await w.pass();
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
  });

  test("a landed card is not resumed by a stored reply", async () => {
    const w = world();
    inReview(w);
    const ask = await stopForReply(w);
    w.store.landingCommit = () => "0123456789abcdef0123456789abcdef01234567";
    reply(w, ask);
    await w.pass();
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
  });
});
