/**
 * An ask that a session stores carries the card of that session, so a card text that the block
 * decider decides reaches the card. The asks come from the real `devd ask`, `devd stuck` and
 * Codex block commands; the model, the spec review and the tracker are stand-ins.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runBlockDecision } from "../../../src/cli/block-decider.ts";
import type { SpecReview } from "../../../src/cli/card-proposal.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import type { SessionRunner } from "../../../src/sessions/runner.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SECRET = "d4".repeat(32);
const ENG = "00000000-0000-4000-8000-000000000001";
const TL = "00000000-0000-4000-8000-0000000000a1";
const COS = "00000000-0000-4000-8000-0000000000c1";
const CARD = "w_A-1";
const INSIDE = (id: string) => ({
  DEVD_SESSION_SECRET: SECRET,
  DEVD_SESSION_ID: id,
  DEVD_ROLE: "engineer",
  DEVD_CARD: CARD,
});
const OLD =
  "# Card\n\n## Goal\n\nMake the parser fast.\n\nThe one condition: it never drops a line.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\n\n## No real run\n\nThe store runs as a fake.\n";
const NEW = OLD.replace("assert: a\n", "assert: a changed\n");
const NEXT = "DECIDER-NEXT-STEP";

type NewSession = Parameters<Store["insertSession"]>[0];
const session = (over: Partial<NewSession>): NewSession => ({
  session_id: ENG,
  name: `eng:${CARD}`,
  role: "engineer",
  card_id: CARD,
  project: "p",
  machine: "hq",
  runtime: "fake",
  handle: ENG,
  cwd: "/w",
  status: "running",
  started_at: 1,
  launch_model: "opus",
  ...over,
});

/** A runner whose stop and detach only succeed; no process starts. */
function scripted(store: Store): SessionRunner {
  const refused = async (): Promise<never> => {
    throw new Error("these tests start no session");
  };
  return loose<SessionRunner>({
    start: refused,
    resume: refused,
    idle: refused,
    pane: refused,
    sendKeys: refused,
    activity: refused,
    machineSessions: refused,
    outsideWork: refused,
    once: refused,
    usage: async () => ok(null),
    buckets: async () => ok(null),
    status: async () => ok("stopped"),
    stop: async () => ok("stopped"),
    detach: async (argv: readonly string[]) => {
      store.appendEvent("done.handoff-completed", { handoff_id: argv[1] ?? "" });
      return ok(undefined);
    },
  });
}

function rig(rows: NewSession[] = [session({})]) {
  const clock = new FakeClock(Date.UTC(2026, 11, 20, 12));
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home, { recursive: true });
  const repo = join(root, "repo");
  mkdirSync(repo);
  const keyFile = join(root, "linear.key");
  writeFileSync(keyFile, "k\n");
  const config = Config.parse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "DEVD_TEST_LINEAR_KEY",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo, connection: "c" } },
    linear: { key_file: keyFile },
    model_registry: [
      { alias: "opus", provider: "anthropic", model: "claude-opus-5-5" },
      { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
    ],
    reviewers: { decision: [{ tool: "claude", model: "sonnet" }] },
    block_decider: { projects: ["p"], daily_usd: 3 },
  });
  writeFileSync(join(home, "config.json"), JSON.stringify({ claude_model: "m" }));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(
    session({ session_id: TL, name: "tl:p", role: "tl", card_id: null, handle: TL }),
  );
  for (const r of rows) {
    store.insertSession(r);
    store.setSessionSecretHash(r.session_id, hashSessionSecret(SECRET));
  }
  store.addSpecReview({
    card_id: CARD,
    round: 1,
    verdict: "PASS",
    reply: "ok",
    draft_sha256: "a".repeat(64),
    draft: OLD,
  });
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress", "card one", OLD, { projectId: "p" });
  const { factory } = fakeFactory({ c: fake });
  const runner = scripted(store);
  let transport: Transport | undefined;
  const deps = (env: Record<string, string>, stdin = ""): CliDeps => ({
    clock,
    ...(transport === undefined ? {} : { transport }),
    env: { HOME: root, DEVD_HOME: home, ...env },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: () => {
      throw new Error("no tracker");
    },
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => runner,
    codeHost: () => {
      throw new Error("no code host");
    },
    git: () => async () => ok({ exitCode: 0, stdout: "", stderr: "" }),
    readStdin: async () => stdin,
  });
  const cli = (argv: readonly string[], env: Record<string, string>, stdin = "") =>
    main(argv, deps(env, stdin));
  const asks = () =>
    store
      .messagesOf(["tl:p", "owner"])
      .filter((m) => m.type === "ask")
      .map((m) => ({ from: m.from_addr, card: m.card_id }));
  const decide = async (id: number, answer: Record<string, unknown>) => {
    const reviewer: ReviewerFactory = (d) => ({
      model: d.model,
      readsCheckout: true,
      async review() {
        return ok({
          message: JSON.stringify(answer),
          usage: {
            input_tokens: 1,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
            output_tokens: 1,
          },
          structured: answer,
          cost_usd: 0.2,
        });
      },
    });
    const silent: Transport = {
      exec: async () => err({ kind: "unreachable", detail: "no answer" }),
    };
    const shell = loose<CliDeps>({
      clock,
      cwd: join(root, "repo"),
      env: { HOME: root, DEVD_HOME: home, DEVD_TEST_LINEAR_KEY: "k" },
      out: () => {},
      err: () => {},
      tracker: factory,
    });
    const review: SpecReview = async (_a, _c, _h, _q, onStoredVerdict) => {
      onStoredVerdict("PASS");
      return 0;
    };
    const result = await runBlockDecision(
      {
        store,
        config,
        home,
        reviewer,
        transport: silent,
        clock,
        logger: new MemoryLogger(clock),
        rows: [],
        decisions: null,
        card: { shell, review },
      },
      id,
      1.5,
    );
    return result;
  };
  return {
    store,
    cli,
    asks,
    decide,
    card: () => fake.descriptions.get("A-1"),
    setTransport: (t: Transport) => {
      transport = t;
    },
  };
}

describe("the card of an ask", () => {
  test("`devd ask` and `devd stuck` of an Engineer store the card of its session", async () => {
    const r = rig();
    const asked = await r.cli(["ask", "tl:p", "which key?"], INSIDE(ENG));
    expect(asked).toBe(0);
    expect(r.asks()).toEqual([{ from: ENG, card: CARD }]);
    const stuck = await r.cli(
      ["stuck", "which greeting?", "--cause", "c", "--tried", "t"],
      INSIDE(ENG),
    );
    expect(stuck === 0 || stuck === 1).toBe(true);
    expect(r.asks()).toEqual([
      { from: ENG, card: CARD },
      { from: ENG, card: CARD },
    ]);
  });

  test("the Codex block report stores the card of its session", async () => {
    const r = rig([
      session({ machine: "worker-a", runtime: "remote", launch_runner: "codex", project: null }),
    ]);
    r.setTransport({
      exec: async () =>
        ok({
          exitCode: 0,
          stdout: JSON.stringify({ result: "stopped", session_id: ENG }),
          stderr: "",
          pid: 1,
          signal: null,
          timedOut: false,
          truncated: false,
          durationMs: 0,
        }),
    });
    const code = await r.cli(["hq", "codex-block", CARD], INSIDE(ENG), "which greeting?");
    expect(code).toBe(0);
    expect(r.asks()).toEqual([{ from: ENG, card: CARD }]);
  });

  test("a card that the sender names stays as given; a session with no card stores none", async () => {
    const r = rig([
      session({}),
      session({
        session_id: COS,
        name: "cos",
        role: "em",
        card_id: null,
        project: null,
        handle: COS,
      }),
    ]);
    r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: ENG,
      to: "tl:p",
      text: "named",
      card_id: "other-1",
    });
    r.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: COS,
      to: "tl:p",
      text: "no card",
    });
    expect(r.asks()).toEqual([
      { from: ENG, card: "other-1" },
      { from: COS, card: null },
    ]);
  });
});

describe("a card text decided on an ask that `devd stuck` stored", () => {
  test("changes the card after a passed text review and answers the Engineer", async () => {
    const r = rig();
    await r.cli(["stuck", "which greeting?", "--cause", "c", "--tried", "t"], INSIDE(ENG));
    const ask = r.store.messagesOf(["tl:p"]).find((m) => m.type === "ask");
    expect(ask).toBeDefined();
    const answer = {
      outcome: "act",
      next_step: NEXT,
      why: "w",
      evidence: ["src/a.ts:1"],
      affected: [],
      changes: [],
      card_text: NEW,
      grants: [],
      sure: true,
      wider_reason: "",
      noticed: [],
    };
    expect(await r.decide(ask?.id ?? -1, answer)).toBe("done");
    expect(r.card()).toBe(NEW);
    expect(r.store.answerTo(ask?.id ?? -1)?.from_addr).toBe("decider");
    expect(r.store.answerTo(ask?.id ?? -1)?.text).toContain(NEXT);
  });
});
