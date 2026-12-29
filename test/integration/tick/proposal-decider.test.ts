/**
 * An open proposal of card text is a block for the decider: one unit starts for it, also when its
 * ask has an answer in words, and the decision ends the proposal. The model, the spec review and
 * the tracker are stand-ins; no git and no process runs.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SpecReview } from "../../../src/cli/card-proposal.ts";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { hashOf } from "../../../src/tick/card-rev.ts";
import type { GroomUnits } from "../../../src/tick/groom-unit.ts";
import {
  closeProposal,
  getProposal,
  lineDiff,
  recordProposal,
} from "../../../src/tick/proposal.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded at run time so that a tree without the modules fails by an assertion, not an import error.
const cliMod = await import("../../../src/cli/block-decider.ts").catch(() => null);
const tickMod = await import("../../../src/tick/block-decider.ts").catch(() => null);
function need<T>(m: T | null): T {
  expect(m).not.toBeNull();
  if (m === null) throw new Error("module missing");
  return m;
}
const runBlockDecision: typeof import("../../../src/cli/block-decider.ts").runBlockDecision = (
  ...a
) => need(cliMod).runBlockDecision(...a);
const blockDeciderStep: typeof import("../../../src/tick/block-decider.ts").blockDeciderStep = (
  ...a
) => need(tickMod).blockDeciderStep(...a);

const T0 = Date.UTC(2026, 11, 20, 12);
const ENG = "11111111-1111-4111-8111-111111111111";
const TL = "33333333-3333-4333-8333-333333333333";
const CARD = "w_A-1";
const OLD =
  "# Card\n\n## Goal\n\nMake the parser fast.\n\nThe one condition: it never drops a line.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: a\nC2 | kind: unit | assert: b\n\n## No real run\n\nThe store and the review run as fakes in the tests.\n";
const NEW = OLD.replace("assert: b\n", "assert: b changed\n");
const NEXT = "DECIDER-NEXT-STEP";
const WHY = "DECIDER-WHY";
const NOTICED = "DECIDER-NOTICED-SECRET-TEXT";

const ANSWER = {
  outcome: "act",
  next_step: NEXT,
  why: WHY,
  evidence: ["src/a.ts:1"],
  affected: [],
  changes: [],
  card_text: "",
  grants: [],
  sure: true,
  wider_reason: "",
  noticed: [NOTICED],
};
type Answer = Record<string, unknown>;

function rig(o: { daily?: number; configured?: boolean } = {}) {
  need(tickMod);
  need(cliMod);
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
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
    ...(o.configured === false
      ? {}
      : { block_decider: { projects: ["p"], daily_usd: o.daily ?? 3 } }),
  });
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const seat = (id: string, name: string, role: "engineer" | "tl") =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? CARD : null,
      project: "p",
      machine: "w1",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: T0 - 1,
      launch_model: "opus",
    });
  seat(ENG, "eng:w_A-1", "engineer");
  seat(TL, "tl:p", "tl");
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
  let answer: Answer = ANSWER;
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
      from: ENG,
      to: "tl:p",
      text,
      card_id: CARD,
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
  const launched: string[] = [];
  let state: "live" | "dead" = "live";
  const units: GroomUnits = {
    platform: "linux",
    launch: (r) => {
      launched.push(r.args.join(" "));
      return true;
    },
    list: () => 0,
    active: () => state,
  };
  const step = () =>
    blockDeciderStep({
      config,
      store,
      env: { DEVD_HOME: home },
      life: { clock },
      groomUnits: units,
    });
  const texts = (to: string): string[] => store.pendingMessages([to]).map((m) => m.text);
  return {
    store,
    clock,
    fake,
    ask,
    run,
    step,
    launched,
    texts,
    sessions: () => sessions,
    setAnswer: (a: Partial<Answer>) => {
      answer = { ...ANSWER, ...a };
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
    setUnit: (s: "live" | "dead") => {
      state = s;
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

const PROPOSED = NEW.replace("assert: a\n", "assert: a proposed\n");

/** The rig, and a proposal that the Engineer made on the card text of now. */
function proposing() {
  const r = rig();
  const { id: proposal } = recordProposal(r.store, {
    card: CARD,
    project: "p",
    by: ENG,
    reason: "C1 cannot hold as written",
    title: "card one",
    body: PROPOSED,
    baseHash: hashOf("card one", OLD),
    diff: lineDiff(OLD, PROPOSED),
  });
  const askId = r.store.eventsOfKind("card.proposed").length > 0 ? proposalAsk(r.store) : 0;
  const status = () => getProposal(r.store, proposal)?.status;
  const toEngineer = () =>
    Array.from({ length: r.store.maxMessageId() }, (_, i) => r.store.getMessage(i + 1))
      .filter(
        (m) =>
          m?.message_kind?.startsWith("card-proposal-") === true &&
          (m.to_addr === ENG || m.to_addr === `eng:${CARD}`),
      )
      .map((m) => m?.text ?? "");
  return { ...r, proposal, askId, status, toEngineer };
}

function proposalAsk(store: Store): number {
  for (let id = store.maxMessageId(); id > 0; id--)
    if (store.getMessage(id)?.message_kind === "card-proposal") return id;
  return 0;
}

describe("an open proposal as a block", () => {
  test("it starts one unit, also with an answer in words; a second pass starts none", () => {
    const r = proposing();
    r.step();
    expect(r.launched).toHaveLength(1);
    expect(r.launched[0]).toContain(`--ask ${r.askId}`);
    r.step();
    expect(r.launched).toHaveLength(1);
    const words = proposing();
    words.store.answerMessage(words.askId, "tl:p", "agreed, go on");
    words.step();
    expect(words.launched).toHaveLength(1);
  });

  test("a closed proposal and a project that is not listed start none", () => {
    const r = proposing();
    closeProposal(r.store, r.proposal, "rejected", "tl:p");
    r.step();
    expect(r.launched).toHaveLength(0);
    const other = rig();
    recordProposal(other.store, {
      card: CARD,
      project: "other",
      by: ENG,
      reason: "r",
      title: "card one",
      body: PROPOSED,
      baseHash: hashOf("card one", OLD),
      diff: lineDiff(OLD, PROPOSED),
    });
    other.step();
    expect(other.launched).toHaveLength(0);
    // The same step with the project listed starts a unit.
    const listed = proposing();
    listed.step();
    expect(listed.launched).toHaveLength(1);
  });
});

describe.each([
  { name: "with no answer", words: false },
  { name: "with an earlier answer in words", words: true },
])("the decision on a proposal, $name", ({ words }) => {
  const make = () => {
    const r = proposing();
    if (words) r.store.answerMessage(r.askId, "tl:p", "agreed, go on");
    return r;
  };

  test("the decider reads the full proposed text and the current card text", async () => {
    const r = make();
    r.whileDeciding(() => {});
    expect(await r.run(r.askId)).toBe("done");
    const input = String(r.store.eventsOfKind("block.decision")[0]?.data.input);
    expect(input).toContain("proposed.md, ok");
    expect(input).toContain(PROPOSED);
    expect(input).toContain("card.md, ok");
    expect(input).toContain(OLD);
  });

  test("a card text that passes the review changes the card and closes the proposal as accepted", async () => {
    const r = make();
    r.setAnswer({ card_text: PROPOSED });
    expect(await r.run(r.askId)).toBe("done");
    expect(r.card()).toBe(PROPOSED);
    expect(r.status()).toBe("accepted");
    const sent = r.toEngineer();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("The criteria changed");
    expect(sent[0]).toContain(NEXT);
  });

  test("an act decision with no card text closes the proposal as rejected with the next step", async () => {
    const r = make();
    expect(await r.run(r.askId)).toBe("done");
    expect(r.card()).toBe(OLD);
    expect(r.status()).toBe("rejected");
    expect(r.toEngineer().join("\n")).toContain(NEXT);
  });

  test("a missing fact closes the proposal as rejected with the fact", async () => {
    const r = make();
    r.setAnswer({ outcome: "missing_fact", next_step: "which key does the parser use?" });
    expect(await r.run(r.askId)).toBe("done");
    expect(r.card()).toBe(OLD);
    expect(r.status()).toBe("rejected");
    expect(r.toEngineer().join("\n")).toContain("which key does the parser use?");
  });

  test("a failed text review closes the proposal as spec-failed with the findings", async () => {
    const r = make();
    r.setAnswer({ card_text: PROPOSED });
    r.setVerdict("FAIL");
    expect(await r.run(r.askId)).toBe("done");
    expect(r.card()).toBe(OLD);
    expect(r.status()).toBe("spec-failed");
    expect(r.toEngineer().join("\n")).toContain("bad point");
  });

  test("a pass up leaves the proposal open and the card as it is", async () => {
    const r = make();
    r.setAnswer({ outcome: "pass_up" });
    expect(await r.run(r.askId)).toBe("done");
    expect(r.card()).toBe(OLD);
    expect(r.status()).toBe("open");
    expect(r.toEngineer()).toHaveLength(0);
  });
});
