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
function world(opts: {
  rounds: number;
  before: "fail" | "refused" | "pass" | "rebase";
  hard?: boolean;
  noRaise?: boolean;
}) {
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
  const seed = (s: Store, card: string, id: string) => {
    seedSpecState(s, card, "PASS", "", `card ${card}`);
    for (let r = 1; r <= opts.rounds; r++)
      s.recordReviewVerdict({
        card_id: card,
        base_commit: "b",
        head_tree: `t${r}`,
        round: r,
        verdict: "FAIL",
        findings: "[]",
      });
    if (opts.hard) for (let i = 0; i < 10; i++) s.addReviewCap(card, "fix");
    if (opts.before === "refused") s.appendEvent("review.refused", { card, reason: "cap-reached" });
    else if (opts.before === "rebase")
      s.appendEvent("ship.call", { card, outcome: "refused", reason: "rebase-conflict" });
    else s.appendEvent("review.call", { card, outcome: opts.before === "fail" ? "FAIL" : "PASS" });
    s.appendEvent("card.blocked", { card, session: id, reason: "cap" });
  };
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
      s.recordSessionExit(id, null);
      s.upsertTrackerCard({
        connection: "c",
        linear_id: LinearId.parse(card),
        title: "t",
        state_id: "s-progress",
        state_name: "In Progress",
        url: "",
        refreshed_at: NOW,
      });
      seed(s, card, id);
    });
    rows.push({
      project: "reads",
      card_id: card,
      machine: "hq",
      attention,
      unread_count: 0,
      exit_reason: null,
      blocked_reason: attention === "blocked" ? "cap" : null,
    });
    return id;
  };
  const ids = new Map<string, string>();
  tracker.put("B-1", "In Progress");
  ids.set("B-1", add("B-1", 101, "blocked"));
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
          if (opts.noRaise) return reply;
          const ok = db((s) => s.raiseReviewCap(card));
          return ok ? reply : { exitCode: 3, stdout: "", stderr: "review-cap-limit" };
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
    holds: () =>
      db((s) => s.eventsOfKind("tick.deferral").filter((e) => e.data.stage === "cap-hold")).map(
        (e) => e.data,
      ),
    acts: () => db((s) => s.eventsOfKind("tick.act").map((e) => e.data.action)),
    pass: async () => {
      await main(["tick"], deps);
      clock.advance(120_000);
    },
  };
}

const ID = (w: { ids: Map<string, string> }) => w.ids.get("B-1") ?? "none";
const holds = (w: ReturnType<typeof world>) => w.holds();

test("a cap block whose cap is still 9 of 9 is not resumed", async () => {
  const w = world({ rounds: 9, before: "refused", noRaise: true });
  await w.pass();
  expect(w.runner.resumes).toEqual([]);
});

test("a cap block whose cap is above the attempts is resumed", async () => {
  const w = world({ rounds: 9, before: "fail" });
  await w.pass();
  expect(w.runner.resumes).toEqual([ID(w)]);
});

test("a held resume leaves one record with the gate, cap and attempts", async () => {
  const w = world({ rounds: 9, before: "refused", noRaise: true });
  await w.pass();
  await w.pass();
  const rec = holds(w);
  expect(rec).toHaveLength(1);
  expect(rec[0]?.gate).toBe("review-cap");
  expect(rec[0]?.cap).toBe(9);
  expect(rec[0]?.attempts).toBe(9);
});

test("a block that is not a review cap is not held", async () => {
  const w = world({ rounds: 9, before: "rebase", noRaise: true });
  await w.pass();
  expect(w.runner.resumes).toEqual([ID(w)]);
  expect(holds(w)).toEqual([]);
});

test("a last-round FAIL block whose cap is not raised is not resumed", async () => {
  const w = world({ rounds: 9, before: "fail", noRaise: true });
  await w.pass();
  expect(w.runner.resumes).toEqual([]);
  expect(holds(w)).toHaveLength(1);
});
