import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Ready", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
} satisfies Config;

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const tracker = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "ready", name: "Ready" },
    { id: "progress", name: "In Progress" },
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  tracker.put("A-1", "In Progress", "one A-1", "", { milestone: "M1", priority: 2 });
  tracker.comments.push({ id: "A-1", body: "an earlier comment" });
  const { factory } = fakeFactory({ one: tracker });
  const dbPath = join(home, ".devd", "devd.db");
  let spawns = 0;
  async function cli(argv: readonly string[]) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-key" },
      cwd: "/nonexistent",
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: () => {
        throw new Error("no reviewer");
      },
      verifyResults: storedVerifyResults,
      runner: () => {
        spawns += 1;
        throw new Error("a card move never starts a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("no ship");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  function withStore<T>(fn: (s: Store) => T): T {
    const opened = Store.open(dbPath, new FakeClock());
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      return fn(opened.value);
    } finally {
      opened.value.close();
    }
  }
  function session(
    status: "running" | "waiting-in-hook" | "gone",
    reason: "blocked" | "done" | "stop" | "wall-time" | null = null,
  ) {
    withStore((s) => {
      s.insertSession({
        session_id: `sid-${status}-${reason ?? "none"}`,
        name: "eng:A-1",
        role: "engineer",
        card_id: "personal_A-1",
        project: "p1",
        machine: "unreachable-box",
        runtime: "claude",
        handle: "h",
        cwd: "/x",
        status,
        started_at: 1,
      });
      if (status === "gone") s.recordSessionExit(`sid-${status}-${reason ?? "none"}`, reason);
    });
  }
  function counts() {
    withStore(() => {});
    const db = new Database(dbPath, { readonly: true });
    try {
      const n = (t: string) =>
        z.object({ n: z.number() }).parse(db.query(`SELECT COUNT(*) AS n FROM ${t}`).get()).n;
      return { sessions: n("sessions"), intents: n("spawn_intents"), spawns };
    } finally {
      db.close();
    }
  }
  const stateOf = () => tracker.cards.get("A-1")?.state.name;
  return { tracker, cli, session, counts, stateOf };
}

describe("devd card move to backlog and todo", () => {
  const targets: [string, string][] = [
    ["backlog", "Backlog"],
    // Stage `todo` shows as the connection's ready name.
    ["todo", "Ready"],
  ];
  for (const [target, name] of targets) {
    test(`${target} sets the card state and changes nothing else`, async () => {
      const t = setup();
      const before = JSON.stringify({ ...t.tracker.cards.get("A-1"), state: null });
      const res = await t.cli(["card", "move", "A-1", target, "--project", "p1"]);
      expect(res.code).toBe(0);
      expect(t.stateOf()).toBe(name);
      expect(JSON.stringify({ ...t.tracker.cards.get("A-1"), state: null })).toBe(before);
      expect(t.tracker.cards.get("A-1")?.milestone).toBe("M1");
      expect(t.tracker.comments).toEqual([{ id: "A-1", body: "an earlier comment" }]);
    });

    test(`${target} creates no session and queues no spawn`, async () => {
      const t = setup();
      t.session("gone");
      const before = t.counts();
      expect((await t.cli(["card", "move", "A-1", target, "--project", "p1"])).code).toBe(0);
      expect(t.counts()).toEqual(before);
    });
  }

  const live: ("running" | "waiting-in-hook")[] = ["running", "waiting-in-hook"];
  for (const status of live) {
    test(`a ${status} session blocks both moves, whatever its machine`, async () => {
      const t = setup();
      t.session(status);
      const before = t.counts();
      for (const target of ["backlog", "todo"]) {
        const res = await t.cli(["card", "move", "A-1", target, "--project", "p1"]);
        expect(res.code).not.toBe(0);
        expect(res.err).toContain("devd stop eng:A-1");
        expect(t.stateOf()).toBe("In Progress");
      }
      expect(t.counts()).toEqual(before);
    });
  }

  test("a card moved to todo stays in the default card list", async () => {
    const t = setup();
    await t.cli(["card", "move", "A-1", "todo", "--project", "p1"]);
    const list = await t.cli(["card", "list", "--project", "p1", "--json"]);
    expect(list.out).toContain('"state":"Ready"');
  });

  test("a gone session does not block the move", async () => {
    const t = setup();
    t.session("gone");
    expect((await t.cli(["card", "move", "A-1", "backlog", "--project", "p1"])).code).toBe(0);
    expect(t.stateOf()).toBe("Backlog");
  });

  const exits: ("blocked" | "done" | "stop" | "wall-time" | null)[] = [
    "blocked",
    "done",
    "stop",
    "wall-time",
    null,
  ];
  for (const reason of exits) {
    test(`a gone session with exit reason ${reason} does not block the move`, async () => {
      const t = setup();
      t.session("gone", reason);
      expect((await t.cli(["card", "move", "A-1", "todo", "--project", "p1"])).code).toBe(0);
      expect(t.stateOf()).toBe("Ready");
    });
  }

  test("an unknown state is refused and the usage lists all six", async () => {
    const t = setup();
    const res = await t.cli(["card", "move", "A-1", "shipped", "--project", "p1"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("backlog, todo, ready, in_progress, in_review, done");
    expect(t.stateOf()).toBe("In Progress");
  });

  test("a reasoned decision still moves to Done", async () => {
    const t = setup();
    expect(
      (
        await t.cli([
          "card",
          "move",
          "A-1",
          "done",
          "--override",
          "--reason",
          "fixture closeout",
          "--project",
          "p1",
        ])
      ).code,
    ).toBe(0);
    expect(t.stateOf()).toBe("Done");
  });
});
