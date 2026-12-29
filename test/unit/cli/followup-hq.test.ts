/**
 * `devd followup` in a session on a worker: the follow-ups live on
 * HQ, and the worker's own store holds none. The fake HQ runs the real `devd hq-store`.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { HQ_SSH, HqWorld, SESSION_ENV } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const CONFIG = {
  connections: {
    one: { kind: "linear", workspace: "w", team: "A", api_key_env: "K1", states: STATES },
    two: { kind: "linear", workspace: "other", team: "B", api_key_env: "K2", states: STATES },
  },
  projects: {
    devd: { repo: "/r/o/devd", connection: "one" },
    other: { repo: "/r/o/other", connection: "two" },
  },
};

function setup() {
  const clock = new FakeClock(5_000);
  const world = new HqWorld(clock);
  const home = tempDir();
  mkdirSync(join(home, ".devd"), { recursive: true });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify({ ...CONFIG, hq: HQ_SSH }));
  const dbPath = join(home, ".devd", "devd.db");
  // A real worker start records its own session before running commands.
  const local = Store.open(dbPath, clock);
  if (!local.ok) throw new Error(local.error.kind);
  local.value.insertSession({
    session_id: SESSION_ENV.DEVD_SESSION_ID,
    name: "eng:MOX-1",
    role: "engineer",
    card_id: "MOX-1",
    project: "devd",
    machine: "hq",
    runtime: "claude",
    handle: SESSION_ENV.DEVD_SESSION_ID,
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  local.value.close();
  const tracker = new FakeTracker([{ id: "s1", name: "Todo" }]);
  const depsOf = (h: string, env: Record<string, string>, transport?: HqWorld) => {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: h, K1: "k", K2: "k", ...env },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: fakeFactory({ one: tracker, two: new FakeTracker([]) }).factory,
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
      readStdin: async () => "",
      ...(transport === undefined ? {} : { transport }),
    };
    return { deps, text: () => ({ out, err }) };
  };
  async function worker(argv: readonly string[], withoutTrackerKey = false) {
    const env = withoutTrackerKey ? { ...SESSION_ENV, K1: "", K2: "" } : SESSION_ENV;
    const d = depsOf(home, env, world);
    const code = await main(argv, d.deps);
    return { code, ...d.text() };
  }
  const hqRows = () => world.store((s) => s.listFollowups({ connection: "one" }));
  const workerRows = () => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return s.value.listFollowups({ connection: "one" });
    } finally {
      s.value.close();
    }
  };
  /** Runs `devd poll` on HQ itself. */
  async function pollOnHq() {
    const d = depsOf(world.home, {});
    return { code: await main(["poll"], d.deps) };
  }
  return { clock, world, worker, hqRows, workerRows, pollOnHq, tracker };
}

describe("devd followup on a worker", () => {
  test("ledger operations on a worker need no tracker credential", async () => {
    const t = setup();
    const added = await t.worker(["followup", "add", "--card", "A-1", "retain diagnosis"], true);
    expect(added).toMatchObject({ code: 0, out: "1\n" });
    expect(t.hqRows()).toMatchObject([{ card_id: "A-1", text: "retain diagnosis" }]);
    expect(t.workerRows()).toEqual([]);
    const listed = await t.worker(["followup", "list", "--card", "A-1"], true);
    expect(listed).toMatchObject({ code: 0, out: "1  open  A-1  retain diagnosis\n" });
    const dropped = await t.worker(["followup", "drop", "1", "--reason", "resolved"], true);
    expect(dropped).toMatchObject({ code: 0, out: "dropped 1\n" });
    expect(t.hqRows()).toMatchObject([{ status: "dropped", drop_reason: "resolved" }]);
    expect(t.workerRows()).toEqual([]);
  });

  test("add puts one open follow-up on HQ, none on the worker, and HQ's poll tells the TL", async () => {
    const t = setup();
    const res = await t.worker(["followup", "add", "--card", "A-1", "x"]);
    expect(res).toMatchObject({ code: 0, out: "1\n" });
    expect(t.hqRows()).toMatchObject([{ id: 1, card_id: "A-1", text: "x", status: "open" }]);
    expect(t.world.store((s) => s.listFollowups({ connection: "two" }))).toEqual([]);
    expect(t.workerRows()).toEqual([]);
    t.world.store((s) => s.appendEvent("card.done", { card: "A-1", session: "x" }));
    expect((await t.pollOnHq()).code).toBe(0);
    const tells = t.world.store((s) => s.messagesOf(["tl:devd"]));
    expect(tells).toHaveLength(1);
    expect(tells[0]?.text).toContain("follow-up 1 on card A-1");
  });

  test("list and drop read and change the HQ row", async () => {
    const t = setup();
    t.world.store((s) => {
      s.addFollowup("one", "A-1", "keep");
      s.addFollowup("one", "A-2", "other");
    });
    const list = await t.worker(["followup", "list", "--card", "A-1", "--open"]);
    expect(list).toMatchObject({ code: 0, out: "1  open  A-1  keep\n" });
    const drop = await t.worker(["followup", "drop", "1", "--reason", "r"]);
    expect(drop).toMatchObject({ code: 0, out: "dropped 1\n" });
    expect(t.hqRows().map((r) => [r.id, r.status, r.drop_reason])).toEqual([
      [1, "dropped", "r"],
      [2, "open", null],
    ]);
    expect(t.workerRows()).toEqual([]);
    expect(await t.worker(["followup", "drop", "1", "--reason", "again"])).toMatchObject({
      code: 0,
      out: "dropped 1\n",
    });
    expect(t.hqRows()[0]?.drop_reason).toBe("r");
  });

  test("a lost reply is retried and HQ holds one follow-up, even when the row was dropped between", async () => {
    const t = setup();
    let lost = false;
    t.world.loseReplyIf = (c) => {
      if (lost || !c.argv.includes("addFollowup")) return null;
      lost = true;
      return { kind: "unreachable", detail: "connection lost" };
    };
    const first = t.worker(["followup", "add", "--card", "A-1", "x"]);
    // Between the lost reply and the retry (2 s later) the row is dropped on HQ.
    for (let i = 0; i < 1_000 && t.world.calls.length === 0; i++) await Promise.resolve();
    t.world.store((s) => s.dropFollowup("one", 1, "gone"));
    t.clock.advance(2_000);
    const res = await first;
    expect(res).toMatchObject({ code: 0, out: "1\n" });
    expect(t.world.calls.filter((c) => c.argv.includes("addFollowup"))).toHaveLength(2);
    expect(t.hqRows()).toMatchObject([{ id: 1, status: "dropped" }]);
  });

  test("two separate runs with the same text add two rows", async () => {
    const t = setup();
    await t.worker(["followup", "add", "--card", "A-1", "x"]);
    await t.worker(["followup", "add", "--card", "A-1", "x"]);
    expect(t.hqRows().map((r) => r.id)).toEqual([1, 2]);
  });

  test("HQ unreachable: add names the op and writes nothing locally", async () => {
    const t = setup();
    t.world.failIf = () => ({ kind: "unreachable", detail: "down" });
    const pending = t.worker(["followup", "add", "--card", "A-1", "x"]);
    for (let i = 0; i < 60; i++) {
      await Promise.resolve();
      t.clock.advance(15_000);
    }
    const res = await pending;
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("addFollowup");
    expect(t.workerRows()).toEqual([]);
    expect(t.hqRows()).toEqual([]);
  });

  test("file exits non-zero on a worker and leaves the HQ row open and unclaimed", async () => {
    const t = setup();
    t.world.store((s) => s.addFollowup("one", "A-1", "x"));
    const res = await t.worker(["followup", "file", "1", "--type", "bug", "--priority", "medium"]);
    expect(res.code).not.toBe(0);
    expect(res.err).toContain("devd followup file runs on HQ");
    expect(t.hqRows()).toMatchObject([{ status: "open", claim_token: null }]);
  });
});
