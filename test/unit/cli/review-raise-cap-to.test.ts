import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { capOf, Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { cardBranch } from "../../helpers/card-worktree.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = [{ id: "s-progress", name: "In Progress" }];
const SESSION = "00000000-0000-4000-8000-000000000001";
const TEXT = "## Decided\n\nD1 | scope: src/b.ts | topic: t | reason: r\n";
const WRONG = "## Decided\n\nD1 | scope: src/a.ts | topic: t | reason: r\n";
const conn = (team: string) => ({
  kind: "linear",
  workspace: "w",
  team,
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});

async function world(opts: {
  role: "em" | "engineer";
  project: string | null;
  projects: Record<string, string>;
  good: string;
}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const connections: Record<string, unknown> = {};
  const projects: Record<string, unknown> = {};
  for (const [name, team] of Object.entries(opts.projects)) {
    connections[`c-${name}`] = conn(team);
    projects[name] = { repo: `/r/${name}`, connection: `c-${name}` };
  }
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", connections, projects }),
  );
  const clock = new FakeClock(1_800_000_000_000);
  const db = <T>(body: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  const trackers: Record<string, FakeTracker> = {};
  for (const name of Object.keys(opts.projects)) {
    trackers[`c-${name}`] = new FakeTracker(STATES);
    trackers[`c-${name}`]?.put("B-1", "In Progress", "t", name === opts.good ? TEXT : WRONG);
  }
  db((s) => {
    s.addSpecReview({
      card_id: "w_B-1",
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(TEXT).digest("hex"),
      draft: TEXT,
    });
    seedSpecState(s, "w_B-1", "PASS", TEXT);
    s.insertSession({
      session_id: SESSION,
      name: `${opts.role}:x`,
      role: opts.role,
      card_id: null,
      project: opts.project,
      machine: "hq",
      runtime: "fake",
      handle: SESSION,
      cwd: home,
      status: "running",
      started_at: 1_000,
    });
    for (let r = 1; r <= 3; r++)
      s.recordReviewVerdict({
        card_id: "w_B-1",
        base_commit: "b",
        head_tree: `t${r}`,
        round: r,
        verdict: "FAIL",
        findings: "[]",
      });
    s.appendEvent("review.call", { card: "w_B-1", outcome: "FAIL", paths: ["src/b.ts"] });
  });
  let err = "";
  const branch = cardBranch("w_B-1", ["src/b.ts"]);
  const deps: CliDeps = {
    clock,
    env: { HOME: home, K: "key", DEVD_SESSION_ID: SESSION },
    cwd: branch.cwd,
    readChange: branch.readChange,
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: fakeFactory(trackers).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no runner");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no code host");
    },
    readStdin: async () => "",
  };
  const raised = () => db((s) => s.eventsOfKind("review.cap-raised")).length;
  const cap = () => db((s) => capOf("normal", s.reviewBudget("w_B-1")));
  return { deps, raised, cap, db, err: () => err };
}

const em = () => world({ role: "em", project: null, projects: { devd: "B" }, good: "devd" });

test("--to 15 on a card at cap 13 sets the cap to 15 and logs the event", async () => {
  const w = await em();
  w.db((s) => {
    s.addReviewCap("w_B-1", "fix");
    s.addReviewCap("w_B-1", "fix", 13);
  });
  expect(w.cap()).toBe(13);
  expect(await main(["review", "raise-cap", "B-1", "--to", "15"], w.deps)).toBe(0);
  expect(w.cap()).toBe(15);
  expect(w.raised()).toBe(1);
});

test("--to at or below the cap, above the hard limit or not whole changes nothing", async () => {
  const w = await em();
  for (const bad of ["9", "2", "31", "4.5", "x", "-1"])
    expect(await main(["review", "raise-cap", "B-1", "--to", bad], w.deps)).toBe(2);
  expect(w.err()).toContain("--to must be a whole number");
  expect(w.cap()).toBe(9);
  expect(w.raised()).toBe(0);
});

test("raise-cap without --to still adds three rounds", async () => {
  const w = await em();
  expect(await main(["review", "raise-cap", "B-1"], w.deps)).toBe(0);
  expect(w.cap()).toBe(12);
});

test("the default step stays three and tick's own raise adds one round", async () => {
  const w = await em();
  w.db((s) => {
    expect(s.addReviewCap("w_B-1", "fix").applied).toBe(3);
    expect(s.raiseReviewCap("w_B-1")).toBe(true);
  });
  expect(w.cap()).toBe(13);
});
