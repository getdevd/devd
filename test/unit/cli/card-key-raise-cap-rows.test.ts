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
const conn = (team: string, workspace: string) => ({
  kind: "linear",
  workspace,
  team,
  api_key_env: "K",
  states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
});

async function world() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      claude_model: "claude-opus-5-5",
      connections: { c: conn("B", "w") },
      projects: { devd: { repo: "/r/devd", connection: "c" } },
    }),
  );
  const key = "w_B-1";
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const s = opened.value;
  const tracker = new FakeTracker(STATES);
  tracker.put("B-1", "In Progress", "t", TEXT);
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
    name: "em:x",
    role: "em",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: SESSION,
    cwd: home,
    status: "running",
    started_at: 1_000,
  });
  const rows = { a: "/wt/first", b: "/wt/second" };
  for (const [repo_key, path] of Object.entries(rows))
    s.recordWorktree({
      card_id: key,
      machine: "hq",
      path,
      branch: "feature/x",
      created_at: 1,
      repo_key,
    });
  s.close();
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
    tracker: fakeFactory({ c: tracker }).factory,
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
  return { deps, err: () => err, home };
}

test("raise-cap refuses a card with two worktree rows and names both paths", async () => {
  const w = await world();
  expect(await main(["review", "raise-cap", "w_B-1"], w.deps)).toBe(3);
  expect(w.err()).toContain("/wt/first");
  expect(w.err()).toContain("/wt/second");
  expect(w.err()).toContain("so the scope cannot be checked");
});
