/** A park records its setter role; the tick lifts a non-owner park by itself and never an owner park. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { activeParks } from "../../../src/tick/park.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner } from "../../helpers/fake-runner.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { FakeTransport } from "../../helpers/fake-transport.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CONFIG = {
  claude_model: "claude-opus-5-5",
  machines: { hq: { slots: 4 } },
  connections: {
    c: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "K",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: {
    p: { repo: "/repo/p", connection: "c", repos: { a: { path: "/a" }, b: { path: "/b" } } },
  },
};
const WHOLE = "Repo: a\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: Check it.\n";

function setup() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const roles: ("em" | "tl" | "planner" | "operator" | "engineer")[] = [
    "em",
    "tl",
    "planner",
    "operator",
    "engineer",
  ];
  for (const role of roles)
    opened.value.insertSession({
      session_id: `id-${role}`,
      name: role,
      role,
      card_id: role === "engineer" ? "A-900" : null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/r",
      status: role === "engineer" ? "gone" : "running",
      started_at: NOW - 600_000,
    });
  opened.value.close();
  const tracker = new FakeTracker([
    { id: "s-back", name: "Backlog" },
    { id: "s-todo", name: "Todo" },
    { id: "s-progress", name: "In Progress" },
    { id: "s-review", name: "In Review" },
    { id: "s-done", name: "Done", type: "completed" },
  ]);
  for (const id of ["A-1", "A-2", "A-3", "A-4"]) tracker.put(id, "Backlog", id, WHOLE);
  tracker.put("A-5", "Backlog", "bare", "Do it.");
  const { factory } = fakeFactory({ c: tracker });
  const runner = new FakeSessionRunner(async () => ({ code: 0, out: "", err: "" }));
  // The month-long advance leaves the standing sessions idle for 7 days: the tick retires them,
  // and the fake runner has no process for them to stop.
  for (const role of ["em", "tl", "operator"]) runner.statusOf.set(`id-${role}`, ok("stopped"));
  const out: string[] = [];
  const spawns = { n: 0 };
  const mk = (who: string | null): CliDeps => ({
    clock,
    env: { HOME: home, K: "key", ...(who === null ? {} : { DEVD_SESSION_ID: who }) },
    cwd: "/nonexistent",
    out: (s) => out.push(s),
    err: (s) => out.push(s),
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    transport: new FakeTransport([]),
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
        spawn: async () => {
          spawns.n++;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    },
  });
  const read = <T>(body: (st: Store) => T): T => {
    const st = Store.open(dbPath, clock);
    if (!st.ok) throw new Error(st.error.kind);
    try {
      return body(st.value);
    } finally {
      st.value.close();
    }
  };
  const park = async (who: string | null, card: string, ...rest: string[]) => {
    out.length = 0;
    const code = await main(
      ["card", "park", card, "--reason", "why", "--project", "p", ...rest],
      mk(who === null ? null : `id-${who}`),
    );
    return { code, text: out.join("\n") };
  };
  const tick = async () => {
    const code = await main(["tick"], mk(null));
    return code;
  };
  const parks = () => read((st) => st.eventsOfKind("card.parked").map((e) => e.data));
  const unparks = () => read((st) => st.eventsOfKind("card.unparked").map((e) => e.data));
  const active = () => read((st) => [...activeParks(st, "p").keys()].sort());
  // Every message ever written, acknowledged or not.
  const messages = () =>
    read((st) => {
      let n = 0;
      while (st.getMessage(n + 1) !== null) n++;
      return n;
    });
  read((st) => st.unackedMessages().filter((m) => m.text.includes("A-1")).length);
  return { spawns, messages, clock, tracker, park, tick, parks, unparks, active, read };
}

test("an em park defaults to 24 hours, an owner park to none, and the role is stored", async () => {
  const t = setup();
  expect((await t.park("em", "A-1")).code).toBe(0);
  expect((await t.park(null, "A-2")).code).toBe(0);
  const [em, owner] = t.parks();
  expect(em).toMatchObject({ role: "em", until: NOW + DAY });
  expect(owner).toMatchObject({ role: "owner", until: null });
});

/** The messages and spawns one tick at 25 hours writes, and the lifts it makes, for a park of `who`. */
async function tickAt25(who: string | null) {
  const t = setup();
  expect((await t.park(who, "A-1")).code).toBe(0);
  t.clock.advance(23 * HOUR);
  expect(await t.tick()).toBe(0);
  expect(t.active()).toEqual(["A-1"]);
  t.clock.advance(2 * HOUR);
  const [sent, started] = [t.messages(), t.spawns.n];
  expect(await t.tick()).toBe(0);
  return { t, sent: t.messages() - sent, started: t.spawns.n - started };
}

test("the tick lifts an operator park once after 24 hours, with no message and no spawn", async () => {
  const lifted = await tickAt25("operator");
  expect(lifted.t.unparks()).toMatchObject([{ card: "A-1", by: "tick", cause: "expired" }]);
  expect(await lifted.t.tick()).toBe(0);
  expect(lifted.t.unparks()).toHaveLength(1);
  // The same tick for an owner park lifts nothing; other rules send the same mail in both, so
  // the lift adds none.
  const kept = await tickAt25(null);
  expect(kept.t.unparks()).toEqual([]);
  expect([lifted.sent, lifted.started]).toEqual([kept.sent, kept.started]);
});

test("a repo-keys-resolve check lifts the park before its until", async () => {
  const t = setup();
  const r = await t.park(
    "operator",
    "A-5",
    "--check",
    "repo-keys-resolve",
    "--until",
    new Date(NOW + 6 * DAY).toISOString(),
  );
  expect(r.code).toBe(0);
  expect(await t.tick()).toBe(0);
  expect(t.active()).toEqual(["A-5"]);
  t.tracker.put("A-5", "Backlog", "bare", WHOLE);
  expect(await t.tick()).toBe(0);
  expect(t.unparks()).toMatchObject([{ card: "A-5", by: "tick", cause: "check" }]);
});

test("an owner park is never lifted by time; one with --after only by that card", async () => {
  const t = setup();
  const month = new Date(NOW + 30 * DAY).toISOString();
  expect((await t.park(null, "A-1", "--until", month)).code).toBe(0);
  expect((await t.park(null, "A-2")).code).toBe(0);
  expect((await t.park(null, "A-3", "--after", "A-4")).code).toBe(0);
  expect(t.parks().map((p) => p.role)).toEqual(["owner", "owner", "owner"]);
  for (const ms of [25 * HOUR, 31 * DAY]) {
    t.clock.advance(ms - (t.clock.now() - NOW));
    expect(await t.tick()).toBe(0);
    expect(t.unparks()).toEqual([]);
  }
  t.tracker.put("A-4", "Done");
  expect(await t.tick()).toBe(0);
  expect(t.unparks()).toMatchObject([{ card: "A-3", after: "A-4" }]);
  expect(t.active()).toEqual(["A-1", "A-2"]);
});

test("refusals write nothing", async () => {
  const t = setup();
  const far = new Date(NOW + 8 * DAY).toISOString();
  const bad = [
    await t.park("engineer", "A-1"),
    await t.park("ghost", "A-1"),
    await t.park("em", "A-1", "--check", "nope"),
    await t.park("em", "A-1", "--until", far),
  ];
  for (const r of bad) expect(r.code).not.toBe(0);
  expect(bad[2]?.text).toContain("nope");
  expect(bad[2]?.text).toContain("spec-review-passes");
  expect(bad[2]?.text).toContain("repo-keys-resolve");
  expect(t.parks()).toEqual([]);
  expect((await t.park("planner", "A-1", "--check", "spec-review-passes")).code).toBe(0);
  expect(t.parks()).toMatchObject([{ role: "planner", check: "spec-review-passes" }]);
});

test("a park with no role is parked by unknown and ends 24 hours after its event, or at its until", async () => {
  const t = setup();
  t.read((st) => {
    st.appendEvent("card.parked", {
      card: "A-1",
      project: "p",
      reason: "r",
      by: "tl",
      until: null,
    });
    st.appendEvent("card.parked", {
      card: "A-2",
      project: "p",
      reason: "r",
      by: "tl",
      until: NOW + 2 * HOUR,
    });
  });
  t.clock.advance(3 * HOUR);
  expect(await t.tick()).toBe(0);
  expect(t.active()).toEqual(["A-1"]);
  t.clock.advance(22 * HOUR);
  expect(await t.tick()).toBe(0);
  expect(t.active()).toEqual([]);
});
