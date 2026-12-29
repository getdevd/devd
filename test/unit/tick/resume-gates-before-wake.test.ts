/** A resume that a gate refuses never starts the stopped worker VM: every gate runs before the wake. */

import { Database } from "bun:sqlite";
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

const ID = "00000000-0000-4000-8000-0000000000f1";
const OTHER = "00000000-0000-4000-8000-0000000000f2";
const T0 = 1_800_000_000_000;
const MIN = 60_000;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

type Opts = { afterWake?: (w: { store: Store; ctx: TickCtx }) => void; vmRunning?: boolean };

/** One Engineer of card A-1; once stopped it is moved to the worker machine w1, whose VM is stopped. */
function world(opts: Opts = {}) {
  const dir = tempDir("devd-gates-");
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
  const clock = new FakeClock(T0);
  const opened = Store.open(join(dir, "d.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const runner = new StubRunner();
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
  let shown = COMMIT;
  const starts: string[] = [];
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: loaded.value.machines,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    // The instance start: counted unless the VM already runs.
    ensure: async (alias) => {
      if (opts.vmRunning !== true) starts.push(alias);
      return { ok: true, value: undefined };
    },
  };
  const ctx: TickCtx = {
    config: loaded.value,
    tracker: () => {
      throw new Error("no tracker");
    },
    unlocked: async (body) => {
      const done = await body();
      opts.afterWake?.({ store, ctx });
      return done;
    },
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
      httpGet: async () => ({ status: 200, body: shown }),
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
  const held = () => kinds("tick.resume-held").map((e) => e.data.why);
  const open = (id: string, card: string) => {
    insertOpen(store, {
      session_id: id,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: dir,
      status: "running",
      started_at: 1_000,
    });
  };
  /** The deploy condition stops reading as satisfied once the stop is cleared. */
  const fadeAfterClear = () => {
    shown = "none";
  };
  const showCommit = () => {
    shown = COMMIT;
  };
  return { store, runner, ctx, pass, kinds, held, starts, open, fadeAfterClear, showCommit, dir };
}

type World = ReturnType<typeof world>;

/** Stops the session on `command:verify`, then records the command: the stop is open and cleared. */
async function clearedStop(w: World, until = "command:verify") {
  w.store.setWait(ID, "waiting for the thing", null, until);
  w.fadeAfterClear();
  await w.pass();
  expect(w.runner.stops).toEqual([ID]);
  w.showCommit();
  const raw = new Database(join(w.dir, "d.db"));
  raw.run("UPDATE sessions SET machine = 'w1' WHERE session_id = ?", [ID]);
  raw.close();
  if (until === "command:verify")
    w.store.appendEvent("command.ok", { session: ID, card: "A-1", command: "verify", key: "k" });
}

describe("a gate that refuses the resume starts no VM", () => {
  test("a landed card: no start, no hold record, the stop is closed", async () => {
    const w = world();
    await clearedStop(w);
    // The card landed: only the locked step reads it.
    const raw = new Database(join(w.dir, "d.db"));
    raw.run("INSERT INTO ship_landings (card_id, commit_sha, at) VALUES ('A-1', ?, 1)", [COMMIT]);
    raw.close();
    w.store.setCardStage("A-1", w.store.cardStage("A-1"), "in_review", "test");
    await w.pass();
    await w.pass();
    await w.pass();
    await w.pass();
    expect(w.starts).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
    expect(w.held()).toEqual([]);
    expect(w.kinds("tick.stop-closed")).toHaveLength(1);
  });

  test("a stop condition that no longer holds on the re-read", async () => {
    const w = world();
    await clearedStop(w, `deploy:p@${COMMIT}`);
    // The cleared stop reads as satisfied once more, then the re-read sees it gone.
    let reads = 0;
    Object.assign(w.ctx.seams, {
      httpGet: async () => ({ status: 200, body: ++reads === 1 ? COMMIT : "none" }),
    });
    await w.pass();
    await w.pass();
    expect(w.starts).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
    expect(w.held()).toEqual(["condition-no-longer-holds"]);
  });

  test("an Engineer that already runs for the card", async () => {
    const w = world();
    await clearedStop(w);
    w.open(OTHER, "A-1");
    await w.pass();
    await w.pass();
    expect(w.starts).toEqual([]);
    expect(w.kinds("session.resume")).toEqual([]);
  });

  test("a parked card", async () => {
    const w = world();
    await clearedStop(w);
    w.store.appendEvent("card.parked", {
      card: "A-1",
      project: "p",
      reason: "operator",
      by: "owner",
      until: null,
    });
    await w.pass();
    await w.pass();
    expect(w.starts).toEqual([]);
    expect(w.held()).toEqual(["parked"]);
  });

  test("a card the allowlist leaves out", async () => {
    const w = world();
    await clearedStop(w);
    Object.assign(w.ctx.config.projects?.p ?? {}, { issue_allowlist: ["B-2"] });
    await w.pass();
    await w.pass();
    expect(w.starts).toEqual([]);
    expect(w.held()).toEqual(["not-listed"]);
  });
});

describe("a resume that no gate refuses starts the VM once", () => {
  test("one start, then the session resumes", async () => {
    const w = world();
    await clearedStop(w);
    await w.pass();
    await w.pass();
    expect(w.starts).toEqual(["w1"]);
    expect(w.runner.resumes).toEqual([ID]);
  });

  test("a VM that already runs gets no start call", async () => {
    const w = world({ vmRunning: true });
    await clearedStop(w);
    await w.pass();
    await w.pass();
    expect(w.starts).toEqual([]);
    expect(w.runner.resumes).toEqual([ID]);
  });
});

describe("the locked checks stay: a change made during the wake still holds", () => {
  const during = (change: (x: { store: Store; ctx: TickCtx }) => void) => {
    let armed = false;
    const w = world({
      // The change comes at the first session read after the wake: after the checks of the rule,
      // inside the preparation under the lock.
      afterWake: (x) => {
        if (!armed) return;
        armed = false;
        const read = x.store.getSession.bind(x.store);
        x.store.getSession = (id) => {
          x.store.getSession = read;
          change(x);
          return read(id);
        };
      },
    });
    return {
      w,
      arm: () => {
        armed = true;
      },
    };
  };

  test("a card parked", async () => {
    const { w, arm } = during(({ store }) =>
      store.appendEvent("card.parked", {
        card: "A-1",
        project: "p",
        reason: "operator",
        by: "owner",
        until: null,
      }),
    );
    await clearedStop(w);
    arm();
    await w.pass();
    await w.pass();
    expect(w.starts).toEqual(["w1"]);
    expect(w.runner.resumes).toEqual([]);
    expect(w.held()).toEqual(["parked"]);
  });

  test("a newer stop closes the cleared one", async () => {
    const { w, arm } = during(({ store }) =>
      store.appendEvent("tick.wait-stop", {
        session: ID,
        card: "A-1",
        project: "p",
        until: null,
        reason: "later",
        started: 1,
        rule: "waiting",
        condition: { kind: "reply", ref: "99" },
      }),
    );
    await clearedStop(w);
    arm();
    await w.pass();
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    expect(w.held()).toEqual(["newer-stop"]);
  });

  test("a card removed from the allowlist", async () => {
    const { w, arm } = during(({ ctx }) => {
      Object.assign(ctx.config.projects?.p ?? {}, { issue_allowlist: ["B-2"] });
    });
    await clearedStop(w);
    arm();
    await w.pass();
    await w.pass();
    expect(w.runner.resumes).toEqual([]);
    expect(w.held()).toEqual(["not-listed"]);
  });
});
