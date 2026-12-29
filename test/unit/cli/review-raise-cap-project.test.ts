import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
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
const conn = (team: string, workspace: string) => ({
  kind: "linear",
  workspace,
  team,
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});

async function world(opts: {
  role: "em" | "engineer";
  project: string | null;
  projects: Record<string, string>;
  good: string;
  /** One workspace for every project, so a team they share names one card key. */
  shared?: boolean;
}) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const connections: Record<string, unknown> = {};
  const projects: Record<string, unknown> = {};
  for (const [name, team] of Object.entries(opts.projects)) {
    connections[`c-${name}`] = conn(team, opts.shared ? "w" : `w-${name}`);
    projects[name] = { repo: `/r/${name}`, connection: `c-${name}` };
  }
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-opus-5-5", connections, projects }),
  );
  // Each project has its own workspace, so the card of the lane that holds it has this key.
  const key = `${opts.shared ? "w" : `w-${opts.good}`}_B-1`;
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
      card_id: key,
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(TEXT).digest("hex"),
      draft: TEXT,
    });
    seedSpecState(s, key, "PASS", TEXT);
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
        card_id: key,
        base_commit: "b",
        head_tree: `t${r}`,
        round: r,
        verdict: "FAIL",
        findings: "[]",
      });
    s.appendEvent("review.call", { card: key, outcome: "FAIL", paths: ["src/b.ts"] });
  });
  let err = "";
  const branch = cardBranch(key, ["src/b.ts"]);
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
  return { deps, raised, err: () => err };
}

test("an EM session with no project reads the card of the project its id names", async () => {
  const w = await world({
    role: "em",
    project: null,
    projects: { devd: "B", other: "Z" },
    good: "devd",
  });
  expect(await main(["review", "raise-cap", "B-1"], w.deps)).toBe(0);
  expect(w.raised()).toBe(1);
});

test("raise-cap --project reads the card from that project", async () => {
  const w = await world({
    role: "em",
    project: null,
    projects: { devd: "B", other: "B" },
    good: "devd",
  });
  expect(await main(["review", "raise-cap", "B-1", "--project", "devd"], w.deps)).toBe(0);
  expect(w.raised()).toBe(1);
});

test("a card id that fits no project, or two projects, raises nothing", async () => {
  const none = await world({
    role: "em",
    project: null,
    projects: { devd: "Q", other: "Z" },
    good: "devd",
  });
  expect(await main(["review", "raise-cap", "B-1"], none.deps)).toBe(2);
  expect(none.err()).toContain("no project reads team B");
  expect(none.raised()).toBe(0);
  const two = await world({
    role: "em",
    project: null,
    projects: { devd: "B", other: "B" },
    good: "devd",
  });
  expect(await main(["review", "raise-cap", "B-1"], two.deps)).toBe(2);
  expect(two.err()).toContain("B-1 is read by more than one workspace");
  expect(two.raised()).toBe(0);
});

test("a session with a project keeps its project over the id prefix", async () => {
  const w = await world({
    role: "engineer",
    project: "other",
    projects: { devd: "B", other: "B" },
    good: "other",
    shared: true,
  });
  // Both projects read team B in one workspace (devd has the wrong text); the session project
  // other (right text) wins.
  expect(await main(["review", "raise-cap", "B-1"], w.deps)).toBe(0);
  expect(w.raised()).toBe(1);
});

test("one project that reads the prefix is the project of a bare id", async () => {
  const w = await world({ role: "em", project: null, projects: { devd: "B" }, good: "devd" });
  expect(await main(["review", "raise-cap", "B-1"], w.deps)).toBe(0);
  expect(w.raised()).toBe(1);
});
