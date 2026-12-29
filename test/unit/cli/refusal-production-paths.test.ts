/**
 * Production paths of card refusals that the refusal audit lists: each path runs as the code runs
 * it, and the test reads the blocker rows that the path wrote. No test code opens a blocker.
 * Command: bun test test/unit/cli/refusal-production-paths.test.ts
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { checkRowScope } from "../../../src/cli/verify.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { JsonlFileLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type LifecycleDeps, resumeSession } from "../../../src/sessions/lifecycle.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { TEST_VERSION, writeRepoConfig } from "../../helpers/preflight.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;

function world(config: Config) {
  const clock = new FakeClock(START);
  const opened = Store.open(join(tempDir(), "db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = new StubRunner();
  store.insertSession({
    session_id: "e",
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "f",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "gone",
    started_at: 1,
  });
  store.upsertTrackerCard({
    connection: "c",
    linear_id: LinearId.parse("A-1"),
    title: "t",
    state_id: "s",
    state_name: "In Progress",
    url: "",
    refreshed_at: clock.now(),
  });
  const deps: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    clock,
    config,
    machines: { f: { slots: 1, ssh: { host: "h", user: "u", key: "/k" } } },
    ensure: async () => ok(undefined),
    lockDir: join(tempDir(), "locks"),
    rolesDir: tempDir(),
  };
  return { store, deps, clock };
}

const req = { session: "e", message: undefined, env: {} };
const causes = (store: Store) => store.listBlockers().map((b) => b.cause);

test("a resume whose card has a FAIL spec review is admitted and opens no blocker", async () => {
  const w = world({ projects: { p: { repo: "/r" } } });
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "t",
    description: "current",
    saved_at: 1,
  });
  w.store.addSpecReview({
    card_id: "A-1",
    round: 1,
    verdict: "FAIL",
    reply: "VERDICT: FAIL",
    draft: "current",
    draft_sha256: createHash("sha256").update("current").digest("hex"),
  });
  seedSpecState(w.store, "A-1", "FAIL", "current");
  const r = await resumeSession(req, w.deps);
  expect(r.ok).toBe(true);
  expect(causes(w.store)).toEqual([]);
});

test("a resume of a parked card is refused and opens no blocker", async () => {
  const w = world({ projects: { p: { repo: "/r" } } });
  w.store.appendEvent("card.parked", { card: "A-1", project: "p", by: "tl" });
  const r = await resumeSession(req, w.deps);
  expect(r.ok).toBe(false);
  expect(causes(w.store)).not.toContain("admit.parked");
  expect(causes(w.store)).toEqual([]);
});

test("a resume that cannot read the tracker project opens the resume.tracker-project-unconfirmed blocker", async () => {
  const evidence = { staging: { origin: "https://x.example", path: "/r" } };
  const w = world(
    loose<Config>({
      connections: { c: { kind: "linear", workspace: "w", team: "A", api_key_env: "K" } },
      projects: { p: { repo: "/r", connection: "c", spec: { evidence } } },
    }),
  );
  const r = await resumeSession(req, w.deps);
  expect(r.ok).toBe(false);
  expect(causes(w.store)).toEqual(["resume.tracker-project-unconfirmed"]);
});

test("a branch that changes rows of other files opens the verify.out-of-scope blocker", async () => {
  const w = world({ projects: { p: { repo: "/r" } } });
  const cwd = tempDir();
  w.store.saveCardText({
    card_id: LinearId.parse("A-1"),
    connection: "c",
    title: "t",
    description: "## Files\n\n`test/integration/cli/new-thing.test.ts`\n",
    saved_at: 1,
  });
  const manifest = JSON.stringify([{ file: "cli/old-m.test.ts", why: "w", budget_s: 5 }]);
  const git = async (r: { args: readonly string[] }) => {
    const out = (exitCode: number, stdout = "") => ok({ exitCode, stdout, stderr: "" });
    const a = r.args.join(" ");
    if (r.args[0] === "cat-file") return out(1);
    if (a.endsWith("manifest.json")) return out(0, manifest);
    if (a.endsWith("budgets-4core.json")) return out(0, JSON.stringify({ "cli/old-b.test.ts": 5 }));
    return out(1);
  };
  const deps = loose<CliDeps>({
    cwd,
    clock: w.clock,
    env: {},
    out: () => {},
    err: () => {},
    git: () => git,
  });
  const dir = join(cwd, "test/integration");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), manifest);
  writeFileSync(join(dir, "budgets-4core.json"), JSON.stringify({ "cli/old-b.test.ts": 9 }));
  const code = await checkRowScope(
    deps,
    w.store,
    loose("A-1"),
    new JsonlFileLogger(join(cwd, "d.log"), w.clock),
    "abc1234",
  );
  expect(code).not.toBeNull();
  expect(causes(w.store)).toEqual(["verify.out-of-scope"]);
});

test("a spawn of a card with no passed spec review opens the admit.no-spec-pass blocker", async () => {
  const home = homeWith({});
  const repo = tempDir();
  writeRepoConfig(repo);
  const config = Config.parse({
    claude_model: "claude-sonnet-5-5",
    projects: { sby: { repo, connection: "c", tracker_project: "sby" } },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "SBY",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
      },
    },
    machines: { hq: { slots: 4 } },
  });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(START);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
  ]);
  tracker.put(
    "SBY-24",
    "Todo",
    "T",
    "## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\n",
    {
      project: "sby",
      projectId: "sby",
    },
  );
  const deps = {
    ...depsFor(
      { home, clock, env: { K: "key" } },
      () => {},
      () => {},
    ),
    cwd: repo,
    tracker: fakeFactory({ c: tracker }).factory,
    runner: () => new StubRunner(),
    preflightFailures: async () => [],
    version: TEST_VERSION,
  };
  const code = await main(["spawn", "engineer", "--card", "SBY-24", "--project", "sby"], deps);
  expect(code).not.toBe(0);
  expect(causes(store)).toEqual(["admit.no-spec-pass"]);
  store.close();
});
