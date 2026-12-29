/**
 * Each end of a proposal sends the proposer a message that answers the ask of that proposal, so the
 * wait on that ask ends. The ask is stored from `eng:<card>`, as `devd card propose` stores it.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runBlockDecision } from "../../../src/cli/block-decider.ts";
import { cardCommand } from "../../../src/cli/card.ts";
import type { SpecReview } from "../../../src/cli/card-proposal.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { parseStopCondition } from "../../../src/core/wait-until.ts";
import type { ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { getProposal } from "../../../src/tick/proposal.ts";
import { readLocal } from "../../../src/tick/wait-condition.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };
const KEY = "k";
const OLD =
  "# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b\n\n## No real run\n\nThe store and the review run as fakes in the tests.\n";
const NEW =
  "# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b changed\n\n## No real run\n\nThe store and the review run as fakes in the tests.\n";
const secretOf = (sid: string) => `secret-of-${sid}`;

type Who = "eng-1" | "eng-2" | "tl-1" | "tl-q" | "em-1" | "owner";

function rig(evidence = false) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const repo = checkoutDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const target = {
    origin: "https://evidence.example.org",
    credential_file: join(home, "absent-credential.json"),
    access_identity: "spec-reader",
  };
  const keyFile = join(home, "linear.key");
  writeFileSync(keyFile, `${KEY}\n`);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      connections: {
        c: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "DEVD_TEST_LINEAR_KEY",
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
      projects: {
        p: {
          repo,
          connection: "c",
          ...(evidence ? { spec: { evidence: { staging: target, sandbox: target } } } : {}),
        },
        q: { repo, connection: "c" },
      },
      linear: { key_file: keyFile },
    }),
  );
  const clock = new FakeClock(1_000);
  const dbPath = join(home, ".devd", "devd.db");
  const opened = Store.open(dbPath, clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const sessions: [string, string, "engineer" | "tl" | "em", string | null, string][] = [
    ["eng-1", "eng:w_A-1", "engineer", "w_A-1", "p"],
    ["eng-2", "eng:w_A-2", "engineer", "w_A-2", "p"],
    ["tl-1", "tl:p", "tl", null, "p"],
    ["tl-q", "tl:q", "tl", null, "q"],
    ["em-1", "em", "em", null, "p"],
  ];
  for (const [session_id, name, role, card_id, project] of sessions)
    store.insertSession({
      session_id,
      name,
      role,
      card_id,
      project,
      machine: "m",
      runtime: "claude",
      handle: session_id,
      cwd: "/w",
      status: "running",
      started_at: 1,
      secret_hash: hashSessionSecret(secretOf(session_id)),
    });
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress", "card one", OLD, { projectId: "p" });
  const { factory } = fakeFactory({ c: fake });
  let verdict: "PASS" | "FAIL" = "PASS";
  const reviewer = new FakeReviewer(() => {
    const message =
      verdict === "PASS" ? "VERDICT: PASS\nfine" : "VERDICT: FAIL\n- [high] bad point";
    const structured = {
      verdict,
      review_text: message,
      untagged_slow_criteria: [],
      real_run_criteria: [],
      long_wait_criteria: [],
    };
    return ok({ message, usage: USAGE, structured });
  });
  const bodyFile = join(home, "body.md");
  writeFileSync(bodyFile, NEW);
  async function cli(who: Who, argv: readonly string[], review?: SpecReview) {
    let out = "";
    let err = "";
    const env: Record<string, string> = { HOME: home, DEVD_TEST_LINEAR_KEY: KEY };
    if (who !== "owner") {
      env.DEVD_SESSION_ID = who;
      env.DEVD_SESSION_SECRET = secretOf(who);
      env.DEVD_PROJECT = who === "tl-q" ? "q" : "p";
      if (who.startsWith("eng")) env.DEVD_ROLE = "engineer";
    }
    const deps: CliDeps = {
      clock,
      env,
      cwd: repo,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("never");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("never");
      },
      readStdin: async () => "",
    };
    const code =
      review === undefined
        ? await main(["card", ...argv], deps)
        : await cardCommand(argv, deps, review);
    return { code, out, err };
  }
  const propose = (who: Who, card = "A-1", reason = "criterion 2 cannot be met") =>
    cli(who, ["propose", card, "--body-file", bodyFile, "--reason", reason, "--project", "p"]);
  const inbox = (to: string) => store.pendingMessages([to]);
  const text = () => fake.descriptions.get("A-1");
  const proposalId = () => store.eventsOfKind("card.proposed").at(-1)?.id ?? -1;
  return {
    cli,
    propose,
    inbox,
    text,
    proposalId,
    store,
    reviewer,
    fake,
    setVerdict: (v: "PASS" | "FAIL") => {
      verdict = v;
    },
  };
}

const D_T0 = Date.UTC(2026, 11, 20, 12);
const D_ENG = "11111111-1111-4111-8111-111111111111";
const D_TL = "33333333-3333-4333-8333-333333333333";
const D_CARD = "w_A-1";
const D_OLD =
  "# Card\n\n## Goal\n\nMake the parser fast.\n\nThe one condition: it never drops a line.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b\n\n## No real run\n\nThe store and the review run as fakes in the tests.\n";
const D_NEW = D_OLD.replace("assert: b\n", "assert: b changed\n");
const D_NEXT = "DECIDER-NEXT-STEP";
const D_WHY = "DECIDER-WHY";
const D_NOTICED = "DECIDER-NOTICED";

const D_ANSWER = {
  outcome: "act",
  next_step: D_NEXT,
  why: D_WHY,
  evidence: ["src/a.ts:1"],
  affected: [],
  changes: [],
  card_text: "",
  grants: [],
  sure: true,
  wider_reason: "",
  noticed: [D_NOTICED],
};
type D_Answer = Record<string, unknown>;

function deciderRig(o: { daily?: number; configured?: boolean } = {}) {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  const repo = join(root, "repo");
  mkdirSync(repo);
  const keyFile = join(root, "linear.key");
  writeFileSync(keyFile, "k\n");
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({ lint: ["true"], test: ["true"], test_report: "junit.xml" }),
  );
  const rawConfig = {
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
    ...(o.configured === false
      ? {}
      : { block_decider: { projects: ["p"], daily_usd: o.daily ?? 3 } }),
  };
  writeFileSync(join(root, ".devd", "config.json"), JSON.stringify(rawConfig));
  const config = Config.parse(rawConfig);
  const clock = new FakeClock(D_T0);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const seat = (id: string, name: string, role: "engineer" | "tl") =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? D_CARD : null,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: D_T0 - 1,
      launch_model: "opus",
      secret_hash: hashSessionSecret(secretOf(id)),
    });
  seat(D_ENG, "eng:w_A-1", "engineer");
  seat(D_TL, "tl:p", "tl");
  store.addSpecReview({
    card_id: D_CARD,
    round: 1,
    verdict: "PASS",
    reply: "ok",
    draft_sha256: "a".repeat(64),
    draft: D_OLD,
  });
  const fake = new FakeTracker([
    { id: "s-todo", name: "Todo" },
    { id: "s-prog", name: "In Progress" },
  ]);
  fake.put("A-1", "In Progress", "card one", D_OLD, { projectId: "p" });
  const { factory } = fakeFactory({ c: fake });
  let answer: D_Answer = D_ANSWER;
  let fail = false;
  let sessions = 0;
  let whileDeciding: () => void = () => {};
  const reviewer: ReviewerFactory = (d) => ({
    model: d.model,
    readsCheckout: true,
    async review() {
      sessions += 1;
      whileDeciding();
      if (fail) return err({ kind: "process-failed", detail: "stand-in failure", usage: null });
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
  const logger = new MemoryLogger(clock);
  const silent: Transport = {
    exec: async () => err({ kind: "unreachable", detail: "no answer from w1" }),
  };
  // The spec review stand-in: `verdict` is its result; `during` runs while it reviews.
  let verdict: "PASS" | "FAIL" = "PASS";
  let during: () => void = () => {};
  const shell = loose<CliDeps>({
    clock,
    cwd: repo,
    env: { HOME: root, DEVD_HOME: home, DEVD_TEST_LINEAR_KEY: "k" },
    out: () => {},
    err: () => {},
    tracker: factory,
  });
  const review: SpecReview = async (_args, _config, _home, quiet, onStoredVerdict) => {
    during();
    onStoredVerdict(verdict);
    if (verdict === "FAIL") {
      quiet.out("VERDICT: FAIL\n- [high] bad point");
      return 1;
    }
    return 0;
  };
  const ask = (text = "Stuck on the parser"): number =>
    store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: D_ENG,
      to: "tl:p",
      text,
      card_id: D_CARD,
    });
  const run = (askId: number, budget = 1.5) =>
    runBlockDecision(
      {
        store,
        config,
        home,
        reviewer,
        transport: silent,
        clock,
        logger,
        rows: [],
        decisions: null,
        card: { shell, review },
      },
      askId,
      budget,
    );
  const texts = (to: string): string[] => store.pendingMessages([to]).map((m) => m.text);
  return {
    root,
    repo,
    factory,
    store,
    clock,
    fake,
    ask,
    run,
    texts,
    sessions: () => sessions,
    setAnswer: (a: Partial<D_Answer>) => {
      answer = { ...D_ANSWER, ...a };
    },
    setFail: () => {
      fail = true;
    },
    setVerdict: (v: "PASS" | "FAIL") => {
      verdict = v;
    },
    whileDeciding: (f: () => void) => {
      whileDeciding = f;
    },
    during: (f: () => void) => {
      during = f;
    },
    everyText: (): string =>
      JSON.stringify(
        Array.from({ length: store.maxMessageId() }, (_, i) => store.getMessage(i + 1)?.text),
      ),
    answersFrom: (id: number) => store.answersTo(id).map((m) => m.from_addr),
    card: () => fake.descriptions.get("A-1"),
    leadNotes: () => store.pendingMessages(["tl:p"]).filter((m) => m.type !== "ask"),
  };
}

const D_PROPOSED = D_NEW.replace("assert: a\n", "assert: a proposed\n");

/** The rig, and a proposal that the Engineer made on the card text of now. */
function proposing() {
  const r = deciderRig();
  const bodyFile = join(r.root, "proposed.md");
  writeFileSync(bodyFile, D_PROPOSED);
  const out: string[] = [];
  const proposeDeps = loose<CliDeps>({
    clock: r.clock,
    cwd: r.repo,
    env: {
      HOME: r.root,
      DEVD_TEST_LINEAR_KEY: "k",
      DEVD_SESSION_ID: D_ENG,
      DEVD_SESSION_SECRET: secretOf(D_ENG),
      DEVD_PROJECT: "p",
      DEVD_ROLE: "engineer",
    },
    out: (t: string) => out.push(t),
    err: (t: string) => out.push(t),
    which: () => null,
    tracker: r.factory,
    readStdin: async () => "",
  });
  return {
    ...r,
    /** The Engineer proposes through `devd card propose`; the ask is the one that command stored. */
    async propose() {
      const code = await main(
        [
          "card",
          "propose",
          "A-1",
          "--body-file",
          bodyFile,
          "--reason",
          "C1 cannot hold as written",
          "--project",
          "p",
        ],
        proposeDeps,
      );
      if (code !== 0) throw new Error(`propose exited ${code}: ${out.join("")}`);
      const proposal = r.store.eventsOfKind("card.proposed").at(-1)?.id ?? -1;
      const askId = proposalAsk(r.store);
      return { proposal, askId };
    },
    status: (proposal: number) => getProposal(r.store, proposal)?.status,
  };
}

function proposalAsk(store: Store): number {
  for (let id = store.maxMessageId(); id > 0; id--)
    if (store.getMessage(id)?.message_kind === "card-proposal") return id;
  return 0;
}

/** A stop on the condition `reply` for `ask`, as `devd waiting --until reply:<ask>` stores it. */
function stopOn(ask: number) {
  return {
    id: 1,
    at: 1,
    session: "s",
    card: "w_A-1",
    project: "p",
    until: null,
    reason: "the answer",
    rule: "waiting",
    condition: parseStopCondition(`reply:${ask}`),
    started: 1,
    hand: false,
    exited: false,
  };
}
const waitState = (store: Store, ask: number | null): string | undefined =>
  ask === null ? undefined : readLocal(store, 2, stopOn(ask))?.state;

const proposedAsk = (store: Store): number => {
  const sent = store.pendingMessages(["tl:p"]).find((m) => m.message_kind === "card-proposal");
  if (sent === undefined) throw new Error("no ask of the proposal");
  return sent.id;
};

describe("a proposal that the Engineer made with devd card propose", () => {
  test.each([
    {
      name: "accepted",
      run: (r: ReturnType<typeof rig>, id: number) => r.cli("tl-1", ["accept", String(id)]),
    },
    {
      name: "rejected",
      run: (r: ReturnType<typeof rig>, id: number) =>
        r.cli("tl-1", ["reject", String(id), "--reason", "no"]),
    },
    {
      name: "spec-failed",
      run: (r: ReturnType<typeof rig>, id: number) => {
        r.setVerdict("FAIL");
        return r.cli("tl-1", ["accept", String(id)]);
      },
    },
  ])("its end ($name) answers the ask of the proposal", async ({ name, run }) => {
    const r = rig();
    expect((await r.propose("eng-1")).code).toBe(0);
    const ask = proposedAsk(r.store);
    expect(r.store.getMessage(ask)?.from_addr).toBe("eng:w_A-1");
    expect(waitState(r.store, ask)).toBe("unsatisfied");
    await run(r, r.proposalId());
    const end = r.store.answersTo(ask);
    expect(end).toHaveLength(1);
    expect(end[0]?.to_addr).toBe("eng:w_A-1");
    expect(end[0]?.reply_to).toBe(ask);
    expect(waitState(r.store, ask)).toBe("satisfied");
    expect(name.length).toBeGreaterThan(0);
  });
});

describe("a proposal that the decider ends", () => {
  test.each([
    { name: "accepted", answer: { card_text: D_PROPOSED }, verdict: "PASS", end: "accepted" },
    { name: "rejected", answer: {}, verdict: "PASS", end: "rejected" },
    { name: "spec-failed", answer: { card_text: D_PROPOSED }, verdict: "FAIL", end: "spec-failed" },
  ])(
    "its end ($name) answers the ask of the proposal",
    async ({ answer, verdict, end: status }) => {
      const r = proposing();
      const { proposal, askId } = await r.propose();
      // `devd card propose` stored the ask from the Engineer's seat.
      expect(r.store.getMessage(askId)?.from_addr).toBe(`eng:${D_CARD}`);
      expect(r.status(proposal)).toBe("open");
      r.setAnswer(answer);
      r.setVerdict(verdict);
      expect(waitState(r.store, askId)).toBe("unsatisfied");
      expect(await r.run(askId)).toBe("done");
      expect(r.status(proposal)).toBe(status);
      expect(r.card()).toBe(status === "accepted" ? D_PROPOSED : D_OLD);
      const ends = r.store
        .answersTo(askId)
        .filter((m) => m.message_kind?.startsWith("card-proposal-"));
      expect(ends).toHaveLength(1);
      expect(ends[0]?.reply_to).toBe(askId);
      expect(waitState(r.store, askId)).toBe("satisfied");
    },
  );
});
