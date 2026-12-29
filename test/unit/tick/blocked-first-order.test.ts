import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];

/** A fake tracker that records each card it is asked to read. */
class CountingTracker extends FakeTracker {
  readonly asked: string[] = [];
  constructor() {
    super(STATES);
  }
  override card(...args: Parameters<FakeTracker["card"]>) {
    this.asked.push(args[0]);
    return super.card(...args);
  }
}

type Kind = "gone" | "blocked";

/** Gone rows first, then blocked rows; every card has a session that ended. */
function world(
  gone: number,
  blocked: number,
  opts: {
    hold?: (card: string) => boolean;
    deferred?: string[];
    plain?: boolean;
    running?: boolean;
    ask?: boolean;
  } = {},
) {
  const hold = opts.hold ?? (() => false);
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      machines: { hq: { slots: 4 } },
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: { reads: { repo: "/r/a", connection: "c" } },
    }),
  );
  const clock = new FakeClock(NOW);
  const dbPath = join(home, ".devd", "devd.db");
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  if (opts.deferred !== undefined) {
    const cards = opts.deferred;
    db((s) => s.appendEvent("tick.deferred", { cards, lanes: [] }));
  }
  const tracker = new CountingTracker();
  const { factory } = fakeFactory({ c: tracker });
  const rows: Record<string, unknown>[] = [];
  const add = (card: string, n: number, attention: Kind) => {
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    db((s) => {
      s.insertSession({
        session_id: id,
        name: `eng:${card}`,
        role: "engineer",
        card_id: card,
        project: "reads",
        machine: "hq",
        runtime: "fake",
        handle: id,
        cwd: home,
        status: "running",
        started_at: 1_000,
      });
      seedSpecState(s, card, "PASS", "", `card ${card}`);
      if (!(opts.running && attention === "blocked")) s.recordSessionExit(id, null);
      if (attention === "blocked") {
        s.upsertTrackerCard({
          connection: "c",
          linear_id: LinearId.parse(card),
          title: "t",
          state_id: "s-progress",
          state_name: "In Progress",
          url: "",
          refreshed_at: NOW,
        });
        if (!opts.plain) s.appendEvent("review.refused", { card, reason: "cap-reached" });
        s.appendEvent("card.blocked", { card, session: id, reason: "cap" });
        if (opts.ask)
          s.addMessage({
            kind: "session-ask",
            type: "ask",
            from: `eng:${card}`,
            to: "tl:reads",
            text: "q",
          });
      }
    });
    rows.push({
      project: "reads",
      card_id: card,
      machine: "hq",
      attention,
      unread_count: hold(card) ? 1 : 0,
      exit_reason: null,
      blocked_reason: attention === "blocked" ? "cap" : null,
    });
    return id;
  };
  const ids = new Map<string, string>();
  for (let i = 1; i <= gone; i++) {
    tracker.put(`G-${i}`, "Done");
    ids.set(`G-${i}`, add(`G-${i}`, i, "gone"));
  }
  for (let i = 1; i <= blocked; i++) {
    tracker.put(`B-${i}`, "In Progress");
    ids.set(`B-${i}`, add(`B-${i}`, 100 + i, "blocked"));
  }
  const runner = new StubRunner();
  const raised: string[] = [];
  const reply = { exitCode: 0, stdout: "", stderr: "" };
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key" },
    cwd: "/nonexistent",
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows }), stderr: "" }),
        raiseCap: async (card: string) => {
          raised.push(card);
          return reply;
        },
        spawn: async () => reply,
        worker: {
          live: async () => {
            throw new Error("no worker");
          },
          stopUnit: async () => {
            throw new Error("no worker");
          },
        },
        tell: async () => reply,
      },
    },
  };
  return {
    tracker,
    raised,
    runner,
    ids,
    flags: () => db((s) => s.eventsOfKind("tick.flag").length),
    errors: () => db((s) => s.eventsOfKind("tick.error")),
    pass: async () => {
      await main(["tick"], deps);
      clock.advance(120_000);
    },
  };
}

test("a blocked row after 20 gone rows is raised and resumed in the first pass", async () => {
  const w = world(20, 1);
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toEqual([w.ids.get("B-1") ?? "none"]);
  expect(w.errors()).toHaveLength(0);
});

test("the gone rows are read in the stored order, 24 reads a pass, all within 2 passes", async () => {
  const w = world(30, 1);
  const passes: string[][] = [];
  for (let pass = 1; pass <= 2; pass++) {
    const from = w.tracker.asked.length;
    await w.pass();
    passes.push(w.tracker.asked.slice(from));
  }
  const g = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `G-${from + i}`);
  expect(passes).toEqual([
    ["B-1", "B-1", ...g(1, 22)],
    [...g(23, 30), ...g(1, 16)],
  ]);
});

test("two blocked rows follow the stored order and come before a deferred gone row", async () => {
  const w = world(20, 2, { deferred: ["G-20", "B-2", "B-1"] });
  await w.pass();
  expect([...new Set(w.tracker.asked)].slice(0, 3)).toEqual(["B-2", "B-1", "G-20"]);
  expect(w.raised).toEqual(["B-2", "B-1"]);
});

test("a blocked row with unread messages is not resumed", async () => {
  const w = world(3, 2, { hold: (card) => card === "B-1" });
  await w.pass();
  expect(w.raised).toEqual(["B-2"]);
  expect(w.runner.resumes).toEqual([w.ids.get("B-2") ?? "none"]);
});

test("a blocked row of a Done card is not resumed", async () => {
  const w = world(0, 1);
  w.tracker.put("B-1", "Done");
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
});

test("a cap-blocked row with an open ask is still raised and resumed; the ask stops only the flag", async () => {
  const w = world(3, 1, { ask: true });
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toEqual([w.ids.get("B-1") ?? "none"]);
  expect(w.flags()).toBe(0);
});

test("a plain blocked row with an open ask is neither resumed nor flagged", async () => {
  const w = world(3, 1, { plain: true, ask: true });
  await w.pass();
  expect(w.runner.resumes).toEqual([]);
  expect(w.flags()).toBe(0);
});

test("a blocked row with a running session is not resumed", async () => {
  const w = world(3, 1, { running: true });
  await w.pass();
  expect(w.runner.resumes).toEqual([]);
});
