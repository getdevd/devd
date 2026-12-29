/** A wait whose condition already holds does not stop the Engineer; a stop whose condition holds after a self-exit resumes it. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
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

/** Every `wait-ended` message written so far. */
const wakes = (w: World) => {
  const all = [];
  for (let id = 1; id <= w.store.maxMessageId(); id++) all.push(w.store.getMessage(id));
  return all.filter((m) => m?.message_kind === "wait-ended");
};

const ended = (w: World, kind: "command.ok" | "command.failed") =>
  w.store.appendEvent(kind, { session: ID, card: "A-1", command: "verify", key: "A-1|verify" });

describe("a wait whose command already ended is not stopped", () => {
  for (const minutes of [null, 30])
    test(minutes === null ? "no wait length" : "a wait length that has not passed", async () => {
      const w = world();
      w.clock.advance(MIN);
      w.store.setWait(ID, "full verify", minutes, "command:verify");
      w.clock.advance(MIN);
      ended(w, "command.ok");
      await w.pass();
      expect(w.kinds("tick.wait-stop")).toEqual([]);
      expect(w.runner.stops).toEqual([]);
      expect(w.store.getSession(ID)?.wait_reason ?? null).toBeNull();
      expect(w.kinds("tick.wait-met")).toHaveLength(1);
      expect(w.kinds("tick.wait-met")[0]?.data).toMatchObject({
        session: ID,
        card: "A-1",
        condition: { kind: "command", ref: "verify" },
      });
      const wake = wakes(w);
      expect(wake).toHaveLength(1);
      await w.pass();
      expect(wakes(w)).toHaveLength(1);
    });

  test("a command still in flight is not ended and not stopped while its verify runs", async () => {
    const w = world();
    w.store.setWait(ID, "full verify", 30, "command:verify");
    w.store.admitVerify(CardId.parse("A-1"), process.pid);
    await w.pass();
    expect(w.kinds("tick.wait-stop")).toEqual([]);
    expect(w.kinds("tick.wait-met")).toEqual([]);
    expect(w.runner.stops).toEqual([]);
    expect(w.store.getSession(ID)?.wait_reason).toBe("full verify");
  });

  test("a wait whose length has passed ends as before", async () => {
    const w = world();
    w.store.setWait(ID, "full verify", 1, "command:verify");
    await w.pass(2);
    expect(w.kinds("tick.wait-stop")).toEqual([]);
    expect(w.store.getSession(ID)?.wait_reason ?? null).toBeNull();
    expect(wakes(w)).toHaveLength(1);
  });
});

describe("a stop whose session exited on its own", () => {
  /** A stop on command:verify, then an exit with no rule. */
  function exitedOnOwn(w: World) {
    w.store.setWait(ID, "full verify", null, "command:verify");
    const started = w.store.getSession(ID)?.wait_started_at ?? null;
    w.clock.advance(MIN);
    const stop = w.store.appendEvent("tick.wait-stop", {
      session: ID,
      card: "A-1",
      project: "p",
      until: null,
      reason: "full verify",
      started,
      rule: "waiting",
      condition: { kind: "command", ref: "verify" },
    });
    w.clock.advance(MIN);
    w.store.recordSessionExit(ID, "ended");
    return stop;
  }

  test("resumes once the command ends", async () => {
    const w = world();
    exitedOnOwn(w);
    w.clock.advance(MIN);
    ended(w, "command.failed");
    await w.pass();
    const [stop] = w.kinds("tick.wait-stop");
    expect(w.kinds("tick.stop-cleared")).toHaveLength(1);
    expect(w.resumesOf(stop?.id ?? -1)).toHaveLength(1);
  });

  test("is not resumed while the command is unmet", async () => {
    const w = world();
    exitedOnOwn(w);
    await w.pass();
    expect(w.kinds("tick.stop-cleared")).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
  });
});
