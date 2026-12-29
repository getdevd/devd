import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { capOf, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const PROSE =
  "Full gate failed on one expected value; I fixed it but the review cap is reached (round 3 PASS was on the tree without it). Need: cap raise for one review.";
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
  before: "fail" | "refused" | "pass";
  hard?: boolean;
  unread?: readonly ("reply" | "ask")[];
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
        verdict: r === opts.rounds ? "PASS" : "FAIL",
        findings: "[]",
      });
    if (opts.hard) for (let i = 0; i < 10; i++) s.addReviewCap(card, "fix");
    s.appendEvent("review.call", { card, outcome: "PASS" });
    s.appendEvent("review.refused", { card, reason: "cap-reached" });
    s.appendEvent("card.blocked", { card, session: id, reason: PROSE });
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
      s.recordSessionExit(id, "blocked");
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
      for (const kind of opts.unread ?? []) {
        if (kind === "ask")
          s.addMessage({ kind: "session-ask", type: "ask", from: "tl:reads", to: id, text: "q" });
        else {
          const q = s.addMessage({
            kind: "session-ask",
            type: "ask",
            from: id,
            to: "tl:reads",
            text: "cap?",
          });
          s.addMessage({
            kind: "session-answer",
            type: "message",
            from: "tl:reads",
            to: id,
            text: "raised",
            reply_to: q,
          });
        }
      }
    });
    rows.push({
      project: "reads",
      card_id: card,
      machine: "hq",
      attention,
      unread_count: (opts.unread ?? []).length,
      exit_reason: null,
      blocked_reason: attention === "blocked" ? PROSE : null,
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
    deps,
    cap: () => db((s) => capOf("normal", s.reviewBudget("B-1"))),
    tracker,
    raised,
    runner,
    ids,
    unread: () =>
      db((s) => s.pendingMessages([ids.get("B-1") ?? "", "eng:B-1"]).map((m) => m.type)),
    acts: () => db((s) => s.eventsOfKind("tick.act").map((e) => e.data.action)),
    pass: async () => {
      await main(["tick"], deps);
      clock.advance(120_000);
    },
  };
}

const ID = (w: { ids: Map<string, string> }) => w.ids.get("B-1") ?? "none";

test("an unread reply to the gone Engineer does not stop the cap raise and resume", async () => {
  const w = world({ rounds: 3, before: "refused", unread: ["reply"] });
  await w.pass();
  expect(w.raised).toEqual(["B-1"]);
  expect(w.runner.resumes).toEqual([ID(w)]);
});

test("the reply stays stored and unread after the recovery", async () => {
  const w = world({ rounds: 3, before: "refused", unread: ["reply"] });
  await w.pass();
  expect(w.unread()).toEqual(["message"]);
});

test("an unread ask besides the reply still holds the cap recovery", async () => {
  const w = world({ rounds: 3, before: "refused", unread: ["reply", "ask"] });
  await w.pass();
  expect(w.raised).toEqual([]);
  expect(w.runner.resumes).toEqual([]);
});
