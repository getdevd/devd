/** Policy choices reach the real review/spawn commands without affecting other lanes. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { fillSlots } from "../../../src/tick/finish.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { FakeReviewer, FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker, routedTransport, startedReply } from "../../helpers/fake-worker.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { addLiveTl } from "../../helpers/live-tl.ts";
import { TEST_VERSION, writeRepoConfig } from "../../helpers/preflight.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BASE = "a".repeat(40);
const TREE = "b".repeat(40);
const TEXT =
  "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\nC2 | kind: post-merge | assert: Works after landing.\n";
const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };
const POLICY = { engineer: "trial", verifier: "trial", reviewers: { default: ["trial"] } };
const ISSUES = [
  { card: "w_A-1", lane: "trial" },
  { card: "w_A-2", lane: "legacy" },
];

async function world(codex = true) {
  const home = homeWith({});
  const repo = tempDir();
  writeRepoConfig(repo);
  const config = Config.parse({
    claude_model: "sonnet",
    verifier_model: "claude-haiku-5-5",
    review_model: "sonnet",
    model_registry: [
      { alias: "trial", runner: "codex", provider: "openai", model: "gpt-6" },
      { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
    ],
    ...(codex ? { engineer_runners: { codex: { home } } } : {}),
    projects: {
      trial: { repo, connection: "c", tracker_project: "trial", lead_policy: POLICY },
      legacy: { repo, connection: "c", tracker_project: "legacy" },
    },
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
      },
    },
    machines: {
      hq: { slots: 4, engineers: false },
      w: {
        slots: 4,
        engineer_runners: ["claude", "codex"],
        ssh: { host: "worker", user: "u", key: "/k" },
        repos: { trial: ["/r"], legacy: ["/r"] },
      },
    },
    tick: { auto_spawn: true },
  });
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const policy = await import("../../../src/core/lead-policy.ts").catch(() => null);
  expect(policy?.issueLeadPolicy).toBeDefined();
  for (const { card, lane } of ISSUES) {
    policy?.issueLeadPolicy(config, store, lane, card);
  }
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "review", name: "Review" },
    { id: "doing", name: "Doing" },
  ]);
  for (const card of ["A-1", "A-2"])
    tracker.put(card, "Todo", "T", TEXT, { project: "trial", projectId: "trial" });
  const runner = new StubRunner();
  const starts: StartRequest[] = [];
  const transport = routedTransport(({ argv, opts }) => {
    if (argv.join(" ") === "devd --version") return ran(0, TEST_VERSION);
    if (argv.join(" ") === "devd worker login") return ran(0, JSON.stringify({ logged_in: true }));
    const configured = configuredWorker(argv, ["trial", "legacy"]);
    if (configured !== undefined) return configured;
    if (argv[0] === "sh") return ran(0);
    if (argv.join(" ") === "devd worker start") {
      const req = StartRequest.parse(JSON.parse(opts.stdin ?? "{}"));
      starts.push(req);
      const reply = startedReply({
        session_id: req.attempt,
        name: `eng:${req.card}`,
        native_session_id: "11111111-1111-4111-8111-111111111112",
      });
      if (!reply.ok) throw new Error("invalid fixture reply");
      return ran(0, JSON.stringify(reply.value));
    }
    throw new Error(`unexpected worker call: ${argv.join(" ")}`);
  });
  const reviewer = new FakeReviewer(() =>
    ok({ message: JSON.stringify({ verdict: "PASS", findings: [] }), usage: USAGE }),
  );
  let stderr = "";
  const deps = {
    ...depsFor(
      { home, clock, env: { K: "key" }, transport },
      () => {},
      (t) => {
        stderr += t;
      },
    ),
    cwd: repo,
    tracker: fakeFactory({ c: tracker }).factory,
    reviewer: reviewer.factory(),
    runner: () => runner,
    preflightFailures: async () => [],
    version: TEST_VERSION,
    readChange: async () =>
      ok({
        baseCommit: BASE,
        headCommit: BASE,
        headTree: TREE,
        diff: "diff --git a/a.ts b/a.ts\n+x\n",
        files: [],
        omitted: [],
      }),
  };
  return {
    home,
    config,
    clock,
    store,
    tracker,
    runner,
    starts,
    reviewer,
    deps,
    error: () => stderr,
  };
}

function verified(store: Store, card: string) {
  const result = VerifyResult.parse({
    card_id: card,
    base_commit: BASE,
    head_commit: BASE,
    tree_id: TREE,
    passed: true,
    error_code: null,
    detail: null,
    class: "fix_check",
    reason: null,
    fix_check: null,
    base_outcomes: null,
    head_outcomes: null,
    attempt: 1,
    duration_ms: 1,
    verified_at: 1,
  });
  store.putVerification(
    {
      card_id: CardId.parse(card),
      base_commit: BASE,
      tree_id: TREE,
      passed: true,
      verified_at: 1,
      result,
    },
    "static",
  );
}

test("the review command uses each issue's lane on one coordinator", async () => {
  const w = await world();
  try {
    for (const { card, lane } of ISSUES) {
      verified(w.store, card);
      const code = await main(["review", "--card", card, "--project", lane], w.deps);
      expect({ code, stderr: w.error() }).toEqual({ code: 0, stderr: "" });
    }
    expect(w.reviewer.toolsGiven).toEqual(["codex", "claude", "codex"]);
    expect(w.reviewer.modelsGiven).toEqual(["gpt-6", "claude-sonnet-5-5", "latest"]);
    expect(w.reviewer.prompts).toHaveLength(2);
  } finally {
    w.store.close();
  }
});

test("the verifier spawn command sends each lead's exact choice to the eligible worker", async () => {
  const w = await world();
  try {
    for (const { card, lane } of ISSUES) {
      w.store.recordLandingEvent(CardId.parse(card), "c", BASE, null);
      const code = await main(
        ["spawn", "engineer", "--verifier", "--card", card, "--project", lane],
        w.deps,
      );
      expect({ code, stderr: w.error() }).toEqual({ code: 0, stderr: "" });
    }
    expect(w.starts.map(({ verifier, model, launch }) => ({ verifier, model, launch }))).toEqual([
      { verifier: true, model: "gpt-6", launch: { runner: "codex", provider: "openai" } },
      { verifier: true, model: "claude-haiku-5-5", launch: undefined },
    ]);
    expect(w.store.sessionsNamed("ver:w_A-1")[0]).toMatchObject({
      verifier: true,
      launch_runner: "codex",
      launch_provider: "openai",
      launch_model: "gpt-6",
    });
  } finally {
    w.store.close();
  }
});

test("confirmed legacy spec reviews need neither unrelated tracker membership nor session authentication", async () => {
  const w = await world();
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: USAGE }));
  try {
    const draft = join(w.home, "draft.md");
    writeFileSync(draft, `# Draft\n\n${TEXT}`);
    const code = await main(["review", "spec", draft, "--card", "A-2", "--project", "legacy"], {
      ...w.deps,
      env: { HOME: w.home, DEVD_SESSION_ID: "unverified-session" },
      tracker: () => {
        throw new Error("a confirmed legacy lane needs no tracker lookup");
      },
      reviewer: reviewer.factory(),
    });
    expect({ code, stderr: w.error() }).toEqual({ code: 0, stderr: "" });
    expect(reviewer.toolsGiven).toEqual(["claude", "codex"]);
    expect(reviewer.modelsGiven).toEqual(["claude-sonnet-5-5", "latest"]);
  } finally {
    w.store.close();
  }
});

test("a new unconfigured issue keeps legacy review after tracker confirmation", async () => {
  const w = await world();
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: USAGE }));
  try {
    w.tracker.put("A-3", "Todo", "T", TEXT, { projectId: "legacy" });
    expect(w.store.leadPolicySnapshot("legacy", "w_A-3")).toBeNull();
    expect(w.store.newestEngineerSession("w_A-3")).toBeNull();
    const draft = join(w.home, "draft.md");
    writeFileSync(draft, `# Draft\n\n${TEXT}`);
    const code = await main(["review", "spec", draft, "--card", "A-3", "--project", "legacy"], {
      ...w.deps,
      reviewer: reviewer.factory(),
    });
    expect({ code, stderr: w.error() }).toEqual({ code: 0, stderr: "" });
    expect(reviewer.toolsGiven).toEqual(["claude", "codex"]);
    expect(reviewer.modelsGiven).toEqual(["claude-sonnet-5-5", "latest"]);
    expect(w.store.leadPolicySnapshot("legacy", "w_A-3")).toEqual({ policy: null });
    verified(w.store, "w_A-3");
    expect(await main(["review", "--card", "A-3", "--project", "legacy"], w.deps)).toBe(0);
    expect(w.reviewer.toolsGiven).toEqual(["claude", "codex"]);
    expect(w.reviewer.modelsGiven).toEqual(["claude-sonnet-5-5", "latest"]);
  } finally {
    w.store.close();
  }
});

test("an unverified project cannot downgrade a possibly governed review", async () => {
  const w = await world();
  try {
    w.tracker.put("A-3", "Todo", "T", TEXT, { projectId: "trial" });
    verified(w.store, "w_A-3");
    expect(await main(["review", "--card", "A-3", "--project", "legacy"], w.deps)).toBe(1);
    expect(w.error()).toContain("confirm the issue's tech lead");
    expect(w.reviewer.toolsGiven).toEqual([]);
    expect(w.store.leadPolicySnapshot("legacy", "w_A-3")).toBeNull();
    const draft = join(w.home, "draft.md");
    writeFileSync(draft, `# Draft\n\n${TEXT}`);
    expect(
      await main(["review", "spec", draft, "--card", "A-3", "--project", "legacy"], w.deps),
    ).toBe(1);
    expect(w.error()).toContain("belongs to project trial, not legacy");
    expect(w.store.leadPolicySnapshot("legacy", "w_A-3")).toBeNull();
  } finally {
    w.store.close();
  }
});

test("a refused spec caller cannot freeze another issue's first policy", async () => {
  const w = await world();
  try {
    w.tracker.put("A-3", "Todo", "T", TEXT, { projectId: "trial" });
    w.store.insertSession({
      session_id: "other-lead",
      name: "tl:legacy",
      role: "tl",
      card_id: null,
      project: "legacy",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: w.home,
      status: "running",
      started_at: w.clock.now(),
      secret_hash: hashSessionSecret("test-secret"),
    });
    const draft = join(w.home, "draft.md");
    writeFileSync(draft, `# Draft\n\n${TEXT}`);
    expect(
      await main(["review", "spec", draft, "--card", "A-3", "--project", "trial"], {
        ...w.deps,
        env: {
          ...w.deps.env,
          DEVD_SESSION_ID: "other-lead",
          DEVD_SESSION_SECRET: "test-secret",
          DEVD_ROLE: "tl",
          DEVD_PROJECT: "legacy",
        },
      }),
    ).toBe(1);
    expect(w.error()).toContain("only available for the issue's lead");
    expect(w.reviewer.toolsGiven).toEqual([]);
    expect(w.store.leadPolicySnapshot("trial", "w_A-3")).toBeNull();
  } finally {
    w.store.close();
  }
});

test("automatic fill waits visibly for the policy provider without recording a failed launch", async () => {
  const w = await world(false);
  try {
    w.tracker.cards.delete("A-2");
    specPass(w.store, "w_A-1", TEXT, "T");
    addLiveTl(w.store, ["trial"], w.clock.now(), w.runner);
    const told: string[] = [];
    await fillSlots(
      {
        config: w.config,
        env: w.deps.env,
        tracker: w.deps.tracker,
        store: w.store,
        life: { clock: w.clock, runner: w.runner },
        unlocked: async (body) => body(),
        lockLost: null,
        failed: false,
        tally: newTally(),
        seams: {
          spawn: async (argv) => {
            let stderr = "";
            const exitCode = await main(argv, {
              ...w.deps,
              err: (t) => {
                stderr += t;
              },
            });
            return { exitCode, stdout: "", stderr };
          },
        },
        tell: async (argv) => {
          told.push(argv[2] ?? "");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      "trial",
    );
    expect(w.starts).toEqual([]);
    expect(w.store.sessionsNamed("eng:w_A-1")).toEqual([]);
    expect(w.store.eventsOfKind("tick.error", "tick.launch", "tick.launch-stop")).toEqual([]);
    // The wait is the blocker of the card: no message, one record.
    expect(told).toEqual([]);
    const held = w.store.listBlockers();
    expect(held).toHaveLength(1);
    expect(held[0]?.detail).toContain("waiting for openai");
    expect(held[0]?.cause).toContain("no-fit");
  } finally {
    w.store.close();
  }
});
