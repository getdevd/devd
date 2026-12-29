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
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** The required allowance, written out so a change of the constant fails these tests. */
const CAP = 24;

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

/** One project with `count` gone rows; each row's card read goes through the real tick. */
function world(count: number) {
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
  const tracker = new CountingTracker();
  const { factory } = fakeFactory({ c: tracker });
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i <= count; i++) {
    const card = `R-${i}`;
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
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
      s.recordSessionExit(id, null);
    });
    rows.push({
      project: "reads",
      card_id: card,
      machine: "hq",
      attention: "gone",
      unread_count: 0,
      exit_reason: null,
      blocked_reason: null,
    });
  }
  const runner = new StubRunner();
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
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  const errors = () => db((s) => s.eventsOfKind("tick.error"));
  // A Done card is left alone after its one read, so no row resumes a session.
  const known = (n: number) => {
    for (let i = 1; i <= n; i++) tracker.put(`R-${i}`, "Done");
  };
  return { tracker, errors, known, pass: () => main(["tick"], deps) };
}

describe("devd tick, the read cap", () => {
  test("a pass makes the cap of reads, leaves the rest unread, writes no tick.error, reads none twice; the next pass reads the cap again", async () => {
    const total = CAP + 4;
    const w = world(total);
    w.known(total);
    await w.pass();
    expect(w.tracker.asked).toHaveLength(CAP);
    expect(new Set(w.tracker.asked).size).toBe(CAP);
    expect(total - new Set(w.tracker.asked).size).toBe(4);
    expect(w.errors()).toHaveLength(0);
    const before = w.tracker.asked.length;
    await w.pass();
    expect(w.tracker.asked.length - before).toBe(CAP);
    expect(new Set(w.tracker.asked.slice(before)).size).toBe(CAP);
    expect(w.errors()).toHaveLength(0);
  });

  test("a failed tracker read still writes one tick.error for that card", async () => {
    const w = world(1);
    await w.pass();
    expect(w.tracker.asked).toEqual(["R-1"]);
    const errors = w.errors();
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data.card).toBe("R-1");
    expect(errors[0]?.data.stage).toBe("card");
  });
});
