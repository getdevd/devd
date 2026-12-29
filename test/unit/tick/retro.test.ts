/** The weekly retro: when the tick starts it, what it reads, and the summary it sends. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { retroModelRef } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { MAX_INPUT_CHARS, type RetroDeps, retroInput, retroStep } from "../../../src/tick/retro.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Monday 2026-12-07 00:00 UTC, the first day of ISO week 2026-W50. */
const MONDAY = Date.UTC(2026, 11, 7);
const WEEK = "2026-W50";

const base: Config = {
  connections: {},
  projects: {},
  // Quiet hours 22:00 to 08:00 UTC cover the configured hour (06:00) of Monday.
  em: { timezone: "UTC", quiet_start: "22:00", quiet_end: "08:00" },
  retro: { enabled: true, every: "week", weekday: 1, hour: 6 },
  models: { retro: "claude-opus-5-5" },
};

type Spawn = { argv: readonly string[]; cwd: string };

function world(config: Config, onSpawn: (store: Store, argv: readonly string[]) => number) {
  const stops: string[] = [];
  const home = tempDir();
  const clock = new FakeClock(MONDAY);
  const path = join(home, "devd.db");
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  // Two names of one kind: a retro run has a pair to compare, so it starts a session.
  store.addGapResource("p", "credential", "key-a");
  store.addGapResource("p", "credential", "key-b");
  const spawns: Spawn[] = [];
  const failures: string[] = [];
  const ctx: RetroDeps = {
    config,
    store,
    env: { HOME: home, DEVD_HOME: home },
    spawn: async (argv, cwd) => {
      spawns.push({ argv, cwd });
      const exitCode = onSpawn(store, argv);
      return { exitCode, stdout: "", stderr: exitCode === 0 ? "" : "refused" };
    },
    stop: async (row, rule) => {
      stops.push(`${row.session_id} ${rule}`);
      return null;
    },
    fail: (failure) => failures.push(failure),
  };
  /** Runs one tick at `ms` after Monday 00:00 UTC. */
  const tickAt = async (ms: number) => {
    clock.advance(MONDAY + ms - clock.now());
    await retroStep(ctx, clock.now());
  };
  const toEm = () =>
    store.messagesOf(["em"]).filter((m) => m.from_addr === "devd" && m.text.startsWith("Retro"));
  return { store, home, spawns, failures, stops, tickAt, toEm, clock, path };
}

/** A start that makes the session row of the retro, ended at once. */
function endedSession(store: Store, argv: readonly string[]): number {
  const week = argv[argv.indexOf("--period") + 1];
  store.insertSession({
    session_id: "retro-session",
    name: `retro:${week}`,
    role: "retro",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "retro",
    cwd: "/w",
    status: "gone",
    started_at: 1,
    secret_hash: hashSessionSecret("s"),
  });
  store.appendEvent("gap.resource-merged", {
    project: "",
    kind: "test-environment",
    from: "staging-proof-host",
    into: "proof-host",
    by: "retro-session",
    reason: "same staging machine",
  });
  return 0;
}

describe("the weekly retro start", () => {
  test("a failed start is tried 3 times in the week, then the summary is stored with no session", async () => {
    const w = world(base, () => 1);
    await w.tickAt(6 * HOUR + 30 * 60_000); // Monday 06:30, in quiet hours
    await w.tickAt(7 * HOUR + 30 * 60_000);
    expect(w.spawns).toHaveLength(0);
    await w.tickAt(8 * HOUR + 5 * 60_000); // first tick after quiet hours end
    await w.tickAt(DAY + 10 * HOUR);
    await w.tickAt(3 * DAY + 10 * HOUR);
    expect(w.spawns).toHaveLength(3);
    const argv = w.spawns[0]?.argv ?? [];
    expect(argv.slice(0, 4)).toEqual(["spawn", "retro", "--period", WEEK]);
    expect(w.store.eventsOfKind("retro.start")).toHaveLength(0);
    expect(w.store.eventsOfKind("retro.start-failed").map((e) => e.data.attempt)).toEqual([
      1, 2, 3,
    ]);
    expect(w.store.eventsOfKind("retro.summary").map((e) => e.data.period)).toEqual([WEEK]);
    expect(w.toEm()).toHaveLength(1);
  });

  test("an ended session gets one summary to the EM however many ticks follow", async () => {
    const w = world(base, endedSession);
    await w.tickAt(8 * HOUR + 5 * 60_000);
    for (const day of [1, 2, 3]) await w.tickAt(day * DAY + 10 * HOUR);
    expect(w.spawns).toHaveLength(1);
    const sent = w.toEm();
    expect(sent).toHaveLength(1);
    const lines = (sent[0]?.text ?? "").split("\n");
    expect(lines[0]).toBe(`Retro ${WEEK}.`);
    expect(lines.slice(1, 4)).toEqual([
      expect.stringContaining("requests raised to the owner"),
      expect.stringContaining("already blocked another open card"),
      expect.stringContaining("fixes landed 14 to 28 days ago"),
    ]);
    expect(lines[4]).toBe(
      "merged test-environment staging-proof-host into proof-host (): same staging machine",
    );
    expect(lines.slice(5, 10)).toEqual([
      "autonomy:",
      expect.stringContaining("owner_prompt_count"),
      expect.stringContaining("owner_messages"),
      expect.stringContaining("stops_by_person"),
      expect.stringContaining("resumes_by_person"),
    ]);
    expect(sent[0]?.message_kind).toBe("retro-summary");
  });

  test("starts none when retro is not enabled, and none with no model", async () => {
    const off = world(
      { ...base, retro: { enabled: false, every: "week", weekday: 1, hour: 6 } },
      () => 0,
    );
    await off.tickAt(8 * HOUR + 5 * 60_000);
    expect(off.spawns).toHaveLength(0);
    const unset = world({ ...base, retro: undefined }, () => 0);
    await unset.tickAt(8 * HOUR + 5 * 60_000);
    expect(unset.spawns).toHaveLength(0);

    const { models: _models, ...noModels } = base;
    const none = world(noModels, () => 0);
    await none.tickAt(8 * HOUR + 5 * 60_000);
    expect(none.spawns).toHaveLength(0);
    expect(none.store.eventsOfKind("retro.start")).toHaveLength(0);
  });
});

describe("the end of the retro session", () => {
  test("stops a retro idle for 5 minutes, and leaves a busy or newly idle one", async () => {
    const w = world(base, () => 0);
    const row = (id: string, idle: number | null) => {
      w.store.insertSession({
        session_id: id,
        name: `retro:${id}`,
        role: "retro",
        card_id: null,
        project: null,
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: "/w",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret("s"),
      });
      w.store.setIdleSince(id, idle);
    };
    const now = MONDAY + 8 * HOUR + 5 * 60_000;
    row("done", now - 6 * 60_000);
    row("fresh", now - 60_000);
    row("busy", null);
    await w.tickAt(8 * HOUR + 5 * 60_000);
    expect(w.stops).toEqual(["done retro-done"]);
  });
});

describe("the model of the retro", () => {
  test("models.retro, else the last name of models.step_up, else none", () => {
    expect(retroModelRef({ models: { retro: "m-retro", step_up: ["a", "b", "c"] } })?.model).toBe(
      "m-retro",
    );
    expect(retroModelRef({ models: { step_up: ["a", "b", "c"] } })?.model).toBe("c");
    expect(retroModelRef({})).toBeUndefined();
  });
});

describe("the retro input file", () => {
  test("holds each name with its 28-day count and the text of the 7-day blockers only", () => {
    const home = tempDir();
    const path = join(home, "devd.db");
    const clock = new FakeClock(MONDAY);
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    const raw = new Database(path);
    const NOW = MONDAY + 10 * DAY;
    const at = (
      ago: number,
      card: string,
      project: string,
      kind: string,
      resource: string,
      what: string,
    ) =>
      raw.run("INSERT INTO events (at, kind, data) VALUES (?, 'owner_need.added', ?)", [
        NOW - ago * DAY,
        JSON.stringify({ card, project, kind, resource, what, by: "eng" }),
      ]);
    const listed: [string, string, string][] = [
      ["p", "test-environment", "proof-host"],
      ["p", "credential", "stripe-key"],
      ["q", "deploy", "staging-deploy"],
    ];
    for (const [project, kind, name] of listed) store.addGapResource(project, kind, name);
    const long = `${"x".repeat(300)}TAIL`;
    at(3, "A-3", "p", "test-environment", "proof-host", long);
    at(10, "A-10", "p", "credential", "stripe-key", "TEXT-OF-TEN-DAYS");
    at(40, "A-40", "q", "deploy", "staging-deploy", "TEXT-OF-FORTY-DAYS");

    const input = retroInput(store, WEEK, NOW);
    expect(input.names).toEqual([
      { project: "p", kind: "credential", resource: "stripe-key", blockers_28_days: 1 },
      { project: "p", kind: "test-environment", resource: "proof-host", blockers_28_days: 1 },
      { project: "q", kind: "deploy", resource: "staging-deploy", blockers_28_days: 0 },
    ]);
    expect(input.blockers.map((b) => b.card)).toEqual(["A-3"]);
    expect(input.blockers[0]?.text).toBe("x".repeat(300));
    const text = JSON.stringify(input);
    expect(text).not.toContain("TEXT-OF-TEN-DAYS");
    expect(text).not.toContain("TEXT-OF-FORTY-DAYS");
    expect(text.length).toBeLessThan(MAX_INPUT_CHARS);
  });

  test("is cut oldest blocker first to fit", () => {
    const home = tempDir();
    const path = join(home, "devd.db");
    const clock = new FakeClock(MONDAY);
    const opened = Store.open(path, clock);
    if (!opened.ok) throw new Error("store");
    const raw = new Database(path);
    const NOW = MONDAY + 10 * DAY;
    raw.exec("BEGIN");
    for (let i = 0; i < 600; i++)
      raw.run("INSERT INTO events (at, kind, data) VALUES (?, 'owner_need.added', ?)", [
        NOW - 6 * DAY + i * 1000,
        JSON.stringify({
          card: `A-${i}`,
          project: "p",
          kind: "credential",
          resource: "stripe-key",
          what: "y".repeat(400),
          by: "eng",
        }),
      ]);
    raw.exec("COMMIT");
    const input = retroInput(opened.value, WEEK, NOW);
    expect(JSON.stringify(input).length).toBeLessThanOrEqual(MAX_INPUT_CHARS);
    expect(input.blockers.length).toBeGreaterThan(0);
    expect(input.blockers.length).toBeLessThan(600);
    expect(input.blockers.at(-1)?.card).toBe("A-599");
  });

  test("gives a cannot-judge blocker the evidence the verifier stored, cut to 300 characters", () => {
    const home = tempDir();
    const clock = new FakeClock(MONDAY);
    const opened = Store.open(join(home, "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    store.addGapResource("p", "test-environment", "proof-host");
    const evidence = `${"z".repeat(300)}TAIL`;
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("A-9"),
        commit_sha: "a".repeat(40),
        verdict: "CANNOT_JUDGE",
        criteria: JSON.stringify([
          {
            n: 1,
            verdict: "CANNOT_JUDGE",
            evidence,
            cause: { kind: "test-environment", resource: "proof-host", project: "p" },
          },
        ]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    const input = retroInput(store, WEEK, MONDAY + DAY);
    expect(input.blockers).toHaveLength(1);
    expect(input.blockers[0]).toMatchObject({
      card: "A-9",
      project: "p",
      kind: "test-environment",
      resource: "proof-host",
      text: "z".repeat(300),
    });
    expect(input.names[0]?.blockers_28_days).toBe(1);
  });
});
