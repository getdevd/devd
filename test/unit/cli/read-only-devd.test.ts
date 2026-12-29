/**
 * DEVD_READ_ONLY=1: the router runs a command only when its read predicate holds for the
 * argv, and a card read caches nothing.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const REFUSED = "devd: refused: ";
const config = {
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "DEVD_TEST_KEY",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p: { repo: "/r/o/one", connection: "one" } },
};

function world() {
  const fake = new FakeTracker([
    { id: "backlog", name: "Backlog", type: "backlog" },
    { id: "todo", name: "Todo" },
    { id: "progress", name: "In Progress" },
    { id: "review", name: "In Review" },
    { id: "done", name: "Done" },
  ]);
  fake.put("A-1", "Todo", "one", "body of one");
  fake.put("A-2", "Backlog", "two");
  fake.put("A-3", "Done", "three");
  const home = tempDir("devd-read-only-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ ...config, claude_model: "claude-sonnet-5-5" }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const clock = new FakeClock(1_000);
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error("no store");
  const store = opened.value;
  store.upsertTrackerCard({
    connection: "one",
    linear_id: LinearId.parse("A-1"),
    title: "old title",
    state_id: "old",
    state_name: "Old",
    url: "https://old",
    refreshed_at: 1,
  });
  // A pinned card that the tracker shows as Done: a caching read would drop the pin.
  store.replacePins("p", ["w_A-1", "w_A-3"]);
  const { factory } = fakeFactory({ one: fake });
  const runner = new StubRunner();
  async function cli(argv: readonly string[], env: Record<string, string> = {}, stdin = "") {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY: "k", DEVD_READ_ONLY: "1", ...env },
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
        throw new Error("never");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => stdin,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  /** What a read-only run must leave alone. */
  function state() {
    const db = new Database(dbPath, { readonly: true });
    try {
      const count = (table: string) =>
        z.object({ n: z.number() }).parse(db.query(`SELECT count(*) AS n FROM ${table}`).get());
      return {
        events: count("events").n,
        messages: count("messages").n,
        cards: db.query("SELECT * FROM tracker_cards ORDER BY linear_id").all(),
        pins: db.query("SELECT * FROM card_pins ORDER BY position").all(),
      };
    } finally {
      db.close();
    }
  }
  return { cli, state, store };
}

/** The table of commands, loaded in the test so a base without it fails by assertion. */
async function commands() {
  const mod = await import("../../../src/cli/router.ts").catch(() => null);
  expect(mod?.COMMANDS).toBeDefined();
  return mod?.COMMANDS ?? new Map();
}

describe("the read predicate of each command", () => {
  test("every key of COMMANDS has one", async () => {
    const table = await commands();
    expect(table.size).toBeGreaterThan(0);
    const missing = [...table].filter(([, entry]) => typeof entry.read !== "function");
    expect(missing.map(([name]) => name)).toEqual([]);
  });
});

describe("with DEVD_READ_ONLY=1", () => {
  test("a write argv of every key is refused and changes nothing", async () => {
    const w = world();
    const before = w.state();
    const writes = [...(await commands())].filter(([, entry]) => !entry.read(["__write__"]));
    expect(writes.length).toBeGreaterThan(30);
    for (const [name] of writes) {
      const r = await w.cli([name, "__write__"]);
      expect([name, r.code, r.err.startsWith(`${REFUSED}${name} writes;`)]).toEqual([
        name,
        1,
        true,
      ]);
    }
    expect(w.state()).toEqual(before);
  });

  test("sessions without --cached, tell and tell after -- are refused", async () => {
    const w = world();
    const before = w.state();
    for (const argv of [
      ["sessions", "--json"],
      ["tell", "owner", "x"],
      ["tell", "owner", "--", "--help"],
      ["metrics", "escalations", "--export", "x"],
    ]) {
      const r = await w.cli(argv);
      expect([argv[0], r.code]).toEqual([argv[0], 1]);
      expect(r.err).toContain(`${REFUSED}${argv[0]} writes; this devd runs read-only`);
    }
    expect(w.state()).toEqual(before);
  });

  test("the refusal of sessions names its read form", async () => {
    const r = await world().cli(["sessions", "--json"]);
    expect(r.code).toBe(1);
    expect(r.err.trimEnd().endsWith("; use: devd sessions --cached --json")).toBe(true);
  });

  test("reads succeed and leave events, cached cards and pins unchanged", async () => {
    const w = world();
    const before = w.state();
    const reads: string[][] = [
      ["events", "--kind", "tick.error", "--since", "1h"],
      ["sessions", "--cached", "--json"],
      ["card", "show", "A-1", "--project", "p"],
      ["card", "show", "A-3", "--project", "p"],
      ["card", "show", "A-1", "--body", "--project", "p"],
      ["card", "list", "--project", "p"],
      ["card", "list", "--ready", "--project", "p"],
      ["card", "list", "--backlog", "--project", "p"],
    ];
    for (const argv of reads) {
      const r = await w.cli(argv);
      expect([argv.join(" "), r.code, r.err]).toEqual([argv.join(" "), 0, ""]);
    }
    expect(w.state()).toEqual(before);
    expect(w.state().pins).toHaveLength(2);
  });

  test("card show --body by a running Engineer of the card records no read", async () => {
    const w = world();
    const id = "00000000-0000-4000-8000-0000000000e1";
    w.store.insertSession({
      session_id: id,
      name: "eng:A-1",
      role: "engineer",
      card_id: "w_A-1",
      project: "p",
      machine: "m",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    const as = { DEVD_SESSION_ID: id, DEVD_SESSION_SECRET: "test-secret" };
    const argv = ["card", "show", "A-1", "--body", "--project", "p"];
    const before = w.state().events;
    expect((await w.cli(argv, as)).code).toBe(0);
    expect(w.state().events).toBe(before);
    // Without the variable the same call records the read: the check above is not vacuous.
    expect((await w.cli(argv, { ...as, DEVD_READ_ONLY: "" })).code).toBe(0);
    expect(w.state().events).toBeGreaterThan(before);
  });

  test("the hook of a call with no session id exits 0", async () => {
    const w = world();
    const before = w.state();
    const r = await w.cli(["hook", "PreToolUse"], {}, "{}");
    expect(r.code).toBe(0);
    expect(w.state().events).toBe(before.events);
  });

  test("without the variable the same card show caches the card", async () => {
    const w = world();
    const r = await w.cli(["card", "show", "A-1", "--project", "p"], { DEVD_READ_ONLY: "" });
    expect(r.code).toBe(0);
    expect(JSON.stringify(w.state().cards)).toContain('"one"');
  });
});
