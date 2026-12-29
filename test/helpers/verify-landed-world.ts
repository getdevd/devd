import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config } from "../../src/core/config.ts";
import { CardId, LinearId } from "../../src/core/ids.ts";
import { ok } from "../../src/core/result.ts";
import { Store } from "../../src/core/store.ts";
import type { LifecycleDeps } from "../../src/sessions/lifecycle.ts";
import { newTally, type TickCtx } from "../../src/tick/pass.ts";
import type { CommandResult } from "../../src/tick/types.ts";
import type { GitRunner } from "../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "./fake-tracker.ts";
import { addLiveTl } from "./live-tl.ts";
import { StubRunner } from "./stub-runner.ts";
import { tempDir } from "./tmp.ts";

export const NOW = 1_800_000_000_000;
export const C1 = "a".repeat(40);
export const C2 = "b".repeat(40);
export const C3 = "c".repeat(40);
export const C4 = "d".repeat(40);
const USAGE = {
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 0,
};
const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done", type: "completed" },
];
const TEXT =
  "## Acceptance criteria\n\nC1 | kind: unit | assert: Local.\nC2 | kind: post-deploy | actor: verifier | host: local | output: /var/proofs/out.txt | assert: Live.\nC3 | kind: post-merge | assert: Main.\n";

const WEB = { name: "local", base_url: "http://127.0.0.1:9", version_path: "/version" };

/** `environment` is the repo's `pmv_environment`; null leaves it out. `git` runs the git calls of the tick. */
export function world(
  version: string | null = C1,
  environment: object | null = WEB,
  git?: GitRunner,
  ids: { card: string; project: string } = { card: "A-1", project: "p" },
  extra: {
    version?: string;
    env?: Record<string, string>;
    inTag?: NonNullable<TickCtx["seams"]["inTag"]>;
    fetchOrigin?: NonNullable<TickCtx["seams"]["fetchOrigin"]>;
  } = {},
) {
  const { card: cardId, project: projectName } = ids;
  const dir = tempDir();
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["true"],
      test: ["true"],
      test_report: "junit.xml",
      ...(environment === null ? {} : { pmv_environment: environment }),
    }),
  );
  const config: Config = {
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { [projectName]: { repo, connection: "c" } },
    machines: { hq: { slots: 4 } },
    maxEngineers: 4,
    watchdog: { minutes: 0, idle_minutes: 0 },
  };
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const runner = addLiveTl(store, [projectName], NOW, new StubRunner());
  // No background job of any session runs.
  runner.activity = async () => ok({ quiet_s: 0, tool_running: false });
  const { factory } = fakeFactory({ c: new FakeTracker(STATES) });
  const shown = { body: version };
  const spawned: string[][] = [];
  const hooks: { duringSpawn?: (session: string) => void; duringVersionRead?: () => void } = {};
  const told: string[][] = [];
  const life: LifecycleDeps = {
    store,
    runner,
    runnerFor: () => runner,
    machines: config.machines,
    maxEngineers: 4,
    clock,
    lockDir: join(dir, "locks"),
    rolesDir: tempDir(),
    ensure: async () => ({ ok: true, value: undefined }),
    ...(git === undefined ? {} : { git }),
  };
  const ctx: TickCtx = {
    config,
    tracker: factory,
    unlocked: async (body) => body(),
    lockLost: null,
    store,
    life,
    version: extra.version ?? "1.0.0",
    env: { HOME: dir, K: "key", ...extra.env },
    seams: {
      ...(extra.inTag === undefined ? {} : { inTag: extra.inTag }),
      ...(extra.fetchOrigin === undefined ? {} : { fetchOrigin: extra.fetchOrigin }),
      scan: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [] }), stderr: "" }),
      raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      // The real spawn starts the verifier in the card's worktree: here it records the row.
      spawn: async (argv): Promise<CommandResult> => {
        spawned.push([...argv]);
        const card = argv[argv.indexOf("--card") + 1] ?? "";
        const id = crypto.randomUUID();
        const flag: { verifier?: true } = argv.includes("--verifier") ? { verifier: true } : {};
        store.insertSession({
          session_id: id,
          name: `${flag.verifier === true ? "ver" : "eng"}:${card}`,
          role: "engineer",
          card_id: card,
          project: projectName,
          machine: "hq",
          runtime: "fake",
          handle: id,
          cwd: dir,
          status: "running",
          // Before the verdicts of the test, which the clock stores at NOW.
          started_at: NOW - 1,
          ...flag,
        });
        runner.status_.set(id, "running");
        hooks.duringSpawn?.(id);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      worker: {
        live: async () => {
          throw new Error("no worker");
        },
        stopUnit: async () => {
          throw new Error("no worker");
        },
      },
      httpGet: async () => {
        hooks.duringVersionRead?.();
        return { status: 200, body: shown.body ?? "no commit here" };
      },
    },
    escalation: { to: [], afterTicks: 1 },
    tell: async (argv) => {
      told.push([...argv]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    tally: newTally(),
    resumed: { landed: false },
    failed: false,
  };
  store.saveCardText({
    card_id: LinearId.parse(cardId),
    connection: "c",
    title: "T",
    description: TEXT,
    saved_at: 1,
  });
  const engineer = (repoKey?: string) => {
    const id = crypto.randomUUID();
    store.insertSession({
      session_id: id,
      name: `eng:${cardId}`,
      role: "engineer",
      card_id: cardId,
      project: projectName,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: dir,
      status: "running",
      started_at: 1_000,
      ...(repoKey === undefined ? {} : { repo_key: repoKey }),
    });
    runner.status_.set(id, "running");
    return id;
  };
  const verifierAt = (startedAt: number) => {
    const id = crypto.randomUUID();
    store.insertSession({
      session_id: id,
      name: `ver:${cardId}`,
      role: "engineer",
      card_id: cardId,
      project: projectName,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: dir,
      status: "running",
      started_at: startedAt,
      verifier: true,
    });
    runner.status_.set(id, "running");
    return id;
  };
  const land = (commit: string) => {
    const id = CardId.parse(cardId);
    if (store.getCard(id) === null)
      store.recordMerge({ card_id: id, repo, merge_time: NOW - 1, card_class: "1-3" });
    const seq = (store.newestLanding(cardId)?.seq ?? 0) + 1;
    store.appendEvent("card.landed", { card: cardId, connection: "c", seq, commit, repos: [] });
    store.recordLanding(id, commit);
  };
  const report = (commit: string, verdict: "PASS" | "FAIL") =>
    store.recordPmvVerdict(
      {
        card_id: CardId.parse(cardId),
        commit_sha: commit,
        verdict,
        criteria: JSON.stringify([
          { n: 2, verdict, evidence: verdict === "FAIL" ? "GET /health gave 500" : "ok" },
          { n: 3, verdict: "PASS", evidence: "ok" },
        ]),
      },
      USAGE,
    );
  const resumed: { key: string; message: string }[] = [];
  const run = async () => {
    // Loaded here and asserted, so a base without the rule fails by assertion.
    const mod = await import("../../src/tick/verify-landed.ts").catch(() => null);
    expect(mod?.verifyLanded).toBeDefined();
    return mod?.verifyLanded(ctx, projectName, async (_p, s, message, step) => {
      // As the real resume does, the step runs once, right before the session restarts.
      const extra = step === undefined ? "" : await step();
      resumed.push({ key: s.key, message: `${message}${extra}` });
      ctx.store.appendEvent("tick.act", {
        key: s.key,
        card: s.card,
        session: null,
        action: "resume",
      });
    });
  };
  const errors = () => store.eventsOfKind("tick.error").map((e) => JSON.stringify(e.data));
  const live = () =>
    store
      .runningSessions()
      .filter((r) => r.card_id === cardId)
      .map((r) => (r.verifier === true ? "verifier" : "engineer"));
  return {
    ctx,
    clock,
    store,
    runner,
    shown,
    spawned,
    hooks,
    told,
    resumed,
    engineer,
    verifierAt,
    land,
    report,
    run,
    live,
    errors,
  };
}
