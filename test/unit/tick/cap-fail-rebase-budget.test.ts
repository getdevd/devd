import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { raiseCapBy } from "../../../src/gates/review/gate.ts";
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

type Kind = "gone" | "blocked" | "running";

function seedVerdicts(s: Store, card: string, opts: { rounds: number; rebase?: boolean }) {
  for (let r = 1; r <= opts.rounds; r++)
    s.recordReviewVerdict({
      card_id: card,
      base_commit: "b",
      head_tree: `t${r}`,
      round: r,
      verdict: "FAIL",
      findings: "[]",
      rebase_review: opts.rebase === true,
    });
}

/** Gone rows first, then blocked rows; every card has a session that ended. */
function world(opts: {
  rounds: number;
  rebase?: boolean;
  done?: boolean;
  attention?: Kind;
  before: "fail" | "refused" | "pass";
  hard?: boolean;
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
    seedVerdicts(s, card, opts);
    if (opts.hard) for (let i = 0; i < 10; i++) s.addReviewCap(card, "rebase");
    if (opts.before === "refused") s.appendEvent("review.refused", { card, reason: "cap-reached" });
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
        state_id: opts.done === true ? "s-done" : "s-progress",
        state_name: opts.done === true ? "Done" : "In Progress",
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
  tracker.put("B-1", opts.done === true ? "Done" : "In Progress");
  ids.set("B-1", add("B-1", 101, opts.attention ?? "blocked"));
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
          const ok = db((s) => raiseCapBy(s, card).applied > 0);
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
    acts: () => db((s) => s.eventsOfKind("tick.act").map((e) => e.data.action)),
    pass: async () => {
      await main(["tick"], deps);
      clock.advance(120_000);
    },
  };
}

const ID = (w: { ids: Map<string, string> }) => w.ids.get("B-1") ?? "none";

test("a rebase-budget last-round FAIL block is raised and resumed once", async () => {
  const w = world({ rounds: 10, rebase: true, before: "fail" });
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toEqual([ID(w)]);
  expect(w.acts().sort()).toEqual(["raise-cap", "resume"]);
});

test("the next pass over the rebase-budget block adds no second raise or resume", async () => {
  const w = world({ rounds: 10, rebase: true, before: "fail" });
  await w.pass();
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toEqual([ID(w)]);
  expect(w.acts().sort()).toEqual(["raise-cap", "resume"]);
});

test("a rebase-budget FAIL block below the rebase cap is not raised", async () => {
  const w = world({ rounds: 9, rebase: true, before: "fail" });
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
});

test("a rebase-budget block at the raise limit gets a cap-limit act and no raise", async () => {
  const w = world({ rounds: 30, rebase: true, before: "fail", hard: true });
  await w.pass();
  expect(w.acts()).toContain("cap-limit");
  expect(w.acts()).not.toContain("raise-cap");
  expect(w.runner.resumes).toEqual([]);
});

test("a rebase-budget block of an Engineer that runs gets no raise or resume", async () => {
  const w = world({ rounds: 10, rebase: true, before: "fail", attention: "running" });
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
});

test("a rebase-budget block of a Done card gets no raise or resume", async () => {
  const w = world({ rounds: 10, rebase: true, before: "fail", done: true });
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
});

test("the real raise lifts the rebase cap above the rounds used before the resume", async () => {
  const w = world({ rounds: 10, rebase: true, before: "fail" });
  await w.pass();
  expect(w.runner.resumes).toEqual([ID(w)]);
});
