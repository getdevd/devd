/** The operator can hand retained work to Claude without changing the issue policy. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { launchTargetOf } from "../../../src/sessions/lifecycle.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import { configuredWorker, routedTransport, startedReply } from "../../helpers/fake-worker.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";
import { TEST_VERSION, writeRepoConfig } from "../../helpers/preflight.ts";
import { specPass } from "../../helpers/spec-pass.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const OLD = "11111111-1111-4111-8111-111111111111";
const TEXT = "## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\n";
const WORKTREE = "/r/retained";
const HANDOFF = [
  "spawn",
  "engineer",
  "--card",
  "A-1",
  "--project",
  "p",
  "--machine",
  "w",
  "--model",
  "sonnet",
  "--override",
  "--reason",
  "continue retained work on Claude",
];

async function world() {
  const home = homeWith({});
  const repo = tempDir();
  writeRepoConfig(repo);
  const config = Config.parse({
    claude_model: "sonnet",
    model_registry: [
      { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
      { alias: "trial", runner: "codex", provider: "openai", model: "gpt-6" },
    ],
    engineer_runners: { codex: { home } },
    projects: {
      p: {
        repo,
        connection: "c",
        lead_policy: {
          engineer: "trial",
          verifier: "trial",
          reviewers: { default: ["trial"] },
        },
      },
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
        engineer_runners: ["codex", "claude"],
        repos: { p: ["/r"] },
        ssh: { host: "worker", user: "u", key: "/k" },
      },
    },
  });
  const save = (next = config) =>
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(next));
  save();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const policy = await import("../../../src/core/lead-policy.ts").catch(() => null);
  expect(policy?.issueLeadPolicy).toBeDefined();
  policy?.issueLeadPolicy(config, store, "p", "w_A-1");
  const snapshot = store.leadPolicySnapshot("p", "w_A-1");
  specPass(store, "w_A-1", TEXT, "T");
  store.insertSession({
    session_id: OLD,
    name: "eng:A-1",
    role: "engineer",
    project: "p",
    card_id: "w_A-1",
    machine: "w",
    runtime: "remote",
    handle: "codex-handle",
    cwd: WORKTREE,
    status: "running",
    started_at: clock.now() - 1,
    launch_runner: "codex",
    launch_provider: "openai",
    launch_model: "gpt-6",
    native_session_id: "11111111-1111-4111-8111-111111111112",
  });
  store.recordWorktree({
    card_id: "w_A-1",
    machine: "w",
    path: WORKTREE,
    branch: "devd/A-1",
    created_at: 1,
  });
  const tracker = new FakeTracker([
    { id: "todo", name: "Todo" },
    { id: "doing", name: "Doing" },
  ]);
  tracker.put("A-1", "Todo", "T", TEXT);
  const starts: StartRequest[] = [];
  const resumes: unknown[] = [];
  const live = new Set([OLD]);
  const workerReply = (argv: readonly string[], stdin: string | undefined) => {
    const request = JSON.parse(stdin ?? "{}");
    const common = { session_id: request.session_id, name: "eng:A-1" };
    switch (argv.join(" ")) {
      case "devd --version":
        return ran(0, TEST_VERSION);
      case "devd worker start": {
        const req = StartRequest.parse(request);
        starts.push(req);
        live.add(req.attempt);
        const reply = startedReply({ session_id: req.attempt, name: "eng:A-1", cwd: WORKTREE });
        if (!reply.ok) throw new Error("invalid start fixture");
        return ran(0, JSON.stringify(reply.value));
      }
      case "devd worker stop": {
        live.delete(request.session_id);
        return ran(0, JSON.stringify({ ...common, result: "stopped" }));
      }
      case "devd worker status":
        return ran(
          0,
          JSON.stringify({
            ...common,
            result: live.has(request.session_id) ? "running" : "stopped",
            handle: "h",
            cwd: WORKTREE,
          }),
        );
      case "devd worker usage":
        return ran(
          0,
          JSON.stringify({ result: "ok", session_id: request.session_id, usage: null }),
        );
      case "devd worker buckets":
        return ran(
          0,
          JSON.stringify({ result: "ok", session_id: request.session_id, buckets: null }),
        );
      case "devd worker messages":
        return ran(
          0,
          JSON.stringify({ result: "ok", session_id: request.session_id, messages: null }),
        );
      case "devd worker resume": {
        resumes.push(request);
        live.add(request.session_id);
        return ran(
          0,
          JSON.stringify({ ...common, result: "resumed", secret_hash: "a".repeat(64) }),
        );
      }
      default:
        throw new Error(`unexpected worker call: ${argv.join(" ")}`);
    }
  };
  const transport = routedTransport(({ argv, opts }) => {
    if (argv[0] === "git" && argv.includes("--show-toplevel")) return ran(0, argv[2] ?? "");
    if (argv[0] === "git" && argv.includes("--git-common-dir")) return ran(0, "/r/.git");
    if (argv[0] === "git" && argv.includes("symbolic-ref")) return ran(0, "devd/A-1");
    const configured = configuredWorker(argv, ["p"]);
    if (configured !== undefined) return configured;
    if (argv[0] === "sh") return ran(0);
    return workerReply(argv, opts.stdin);
  });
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
    runner: () => new StubRunner(),
    preflightFailures: async () => [],
    version: TEST_VERSION,
  };
  return { store, config, clock, starts, resumes, deps, snapshot, save, error: () => stderr };
}

test("stop then explicit owner spawn hands the retained checkout to Claude and pins resumes", async () => {
  const w = await world();
  try {
    expect(await main(["stop", OLD], w.deps)).toBe(0);
    expect(w.store.getSession(OLD)).toMatchObject({ status: "gone", exit_reason: "stop" });
    expect(w.store.getWorktree("w_A-1", "w")?.retained).toBeUndefined();
    const code = await main(HANDOFF, w.deps);
    expect({ code, error: w.error() }).toEqual({ code: 0, error: "" });
    expect(w.starts).toHaveLength(1);
    expect(w.starts[0]).toMatchObject({ existing_worktree: WORKTREE, model: "claude-sonnet-5-5" });
    // The existing wire protocol omits the built-in Claude provider.
    expect(w.starts[0]?.launch).toBeUndefined();
    const row = w.store.newestEngineerSession("w_A-1", true);
    expect(row).toMatchObject({
      cwd: WORKTREE,
      launch_runner: "claude",
      launch_provider: "anthropic",
      launch_model: "claude-sonnet-5-5",
    });
    if (row === null) throw new Error("no recovery session");
    expect(w.store.leadPolicySnapshot("p", "w_A-1")).toEqual(w.snapshot);
    const changed = Config.parse({
      ...w.config,
      claude_model: "trial",
      model_registry: w.config.model_registry?.filter((r) => r.alias !== "sonnet"),
    });
    expect(launchTargetOf(row, changed, w.store)).toMatchObject({
      model: "claude-sonnet-5-5",
      launch: { runner: "claude", provider: "anthropic" },
    });
    w.save(changed);
    expect(await main(["stop", row.session_id], w.deps)).toBe(0);
    expect(await main(["resume", row.session_id], w.deps)).toBe(0);
    expect(w.resumes).toHaveLength(1);
    expect(w.resumes[0]).toMatchObject({ session_id: row.session_id });
    expect(w.store.getSession(row.session_id)).toMatchObject({
      launch_model: "claude-sonnet-5-5",
      launch_runner: "claude",
      launch_provider: "anthropic",
    });
    expect(w.store.getSession(OLD)?.launch_runner).toBe("codex");
    expect(w.store.leadPolicySnapshot("p", "w_A-1")).toEqual(w.snapshot);
  } finally {
    w.store.close();
  }
});

test.each([
  "live",
  "blocked",
  "idle",
  "no override",
  "different checkout",
  "different machine",
  "Codex model",
  "verifier",
  "lead",
])("a %s recovery request cannot override the saved policy", async (variant) => {
  const w = await world();
  try {
    if (variant !== "live")
      w.store.recordSessionExit(
        OLD,
        variant === "blocked" ? "blocked" : variant === "idle" ? "idle" : "stop",
      );
    let args = [...HANDOFF];
    let env = w.deps.env;
    if (variant === "no override") args = args.slice(0, args.indexOf("--override"));
    if (variant === "different checkout") args.push("--worktree", "/r/elsewhere");
    if (variant === "different machine") args[args.indexOf("w")] = "hq";
    if (variant === "Codex model") args[args.indexOf("sonnet")] = "trial";
    if (variant === "verifier") args.push("--verifier");
    if (variant === "lead") {
      w.store.insertSession({
        session_id: "lead",
        name: "tl:p",
        role: "tl",
        project: "p",
        card_id: null,
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/p",
        status: "running",
        started_at: 1,
        secret_hash: hashSessionSecret("test-secret"),
      });
      env = {
        ...env,
        DEVD_SESSION_ID: "lead",
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_ROLE: "tl",
      };
    }
    expect(await main(args, { ...w.deps, env })).not.toBe(0);
    expect(w.starts).toEqual([]);
    expect(w.store.leadPolicySnapshot("p", "w_A-1")).toEqual(w.snapshot);
  } finally {
    w.store.close();
  }
});

test("owner recovery still obeys the issue allowlist", async () => {
  const w = await world();
  try {
    w.store.recordSessionExit(OLD, "stop");
    const project = w.config.projects?.p;
    w.save(
      Config.parse({ ...w.config, projects: { p: { ...project, issue_allowlist: ["A-2"] } } }),
    );
    expect(await main(HANDOFF, w.deps)).not.toBe(0);
    expect(w.error()).toContain("allowlist");
    expect(w.starts).toEqual([]);
  } finally {
    w.store.close();
  }
});

test("owner recovery still obeys the configured tier ceiling", async () => {
  const w = await world();
  try {
    w.store.recordSessionExit(OLD, "stop");
    w.save(
      Config.parse({
        ...w.config,
        model_registry: [
          ...(w.config.model_registry ?? []),
          { alias: "middle", runner: "codex", provider: "openai", model: "gpt-6-mid" },
          { alias: "large", runner: "codex", provider: "openai", model: "gpt-6-max" },
          { alias: "small-a", provider: "anthropic", model: "claude-haiku-5-5" },
          { alias: "middle-a", provider: "anthropic", model: "claude-sonnet-4-6" },
        ],
        tiers: {
          low: { openai: "trial", anthropic: "small-a" },
          mid: { openai: "middle", anthropic: "middle-a" },
          high: { openai: "large", anthropic: "sonnet" },
        },
        max_tier: "low",
      }),
    );
    expect(await main(HANDOFF, w.deps)).not.toBe(0);
    expect(w.error()).toContain("max_tier");
    expect(w.starts).toEqual([]);
    expect(w.store.leadPolicySnapshot("p", "w_A-1")).toEqual(w.snapshot);
  } finally {
    w.store.close();
  }
});
