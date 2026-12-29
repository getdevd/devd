/**
 * The block decider acts: a stored decision goes to the worker as the answer of `decider`, a card
 * text goes through the spec review first, and what the decider does not settle goes to the tech
 * lead. The model, the spec review and the tracker are stand-ins; no git and no process runs.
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
import type { GroomUnits } from "../../../src/tick/groom-unit.ts";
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
const deciderHolds: typeof import("../../../src/tick/block-decider.ts").deciderHolds = (...a) =>
  need(tickMod).deciderHolds(...a);
const unitMaxMs = (): number => need(tickMod).UNIT_MAX_MS;

const T0 = Date.UTC(2026, 11, 20, 12);
const MIN = 60_000;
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

describe("an act decision with no card text", () => {
  test("the worker gets one answer from decider with the step and the reason; the wait ends; the tech lead is not woken", async () => {
    const r = rig();
    const id = r.ask();
    expect(await r.run(id)).toBe("done");
    const answers = r.store.answersTo(id);
    expect(answers).toHaveLength(1);
    expect(answers[0]?.from_addr).toBe("decider");
    expect(answers[0]?.to_addr).toBe(ENG);
    expect(answers[0]?.text).toContain(NEXT);
    expect(answers[0]?.text).toContain(WHY);
    // The ask is acked, so nothing is pending for the tech lead and the worker has the answer.
    expect(r.store.pendingMessages(["tl:p"])).toHaveLength(0);
    expect(r.store.pendingMessages([ENG]).map((m) => m.id)).toContain(answers[0]?.id ?? -1);
    // `noticed` is in no message.
    expect(r.everyText()).not.toContain(NOTICED);
  });

  test("a missing fact asks the worker for that fact", async () => {
    const r = rig();
    const id = r.ask();
    r.setAnswer({ outcome: "missing_fact", next_step: "which key does the parser use?" });
    expect(await r.run(id)).toBe("done");
    const answer = r.store.answerTo(id);
    expect(answer?.from_addr).toBe("decider");
    expect(answer?.text).toContain("which key does the parser use?");
    expect(r.store.pendingMessages(["tl:p"])).toHaveLength(0);
  });

  test("an ask that was answered while the unit ran gets no second answer", async () => {
    const r = rig();
    const id = r.ask();
    r.store.answerMessage(id, "tl:p", "the tech lead says: do Y");
    expect(await r.run(id)).toBe("done");
    expect(r.answersFrom(id)).toEqual(["tl:p"]);
  });
});

describe("an act decision with a card text", () => {
  test("the card changes only after a review PASS, and the worker gets the answer", async () => {
    const r = rig();
    const id = r.ask();
    r.setAnswer({ card_text: NEW });
    expect(await r.run(id)).toBe("done");
    expect(r.card()).toBe(NEW);
    expect(r.answersFrom(id)).toEqual(["decider"]);
    expect(r.store.answerTo(id)?.text).toContain(NEXT);
    expect(r.leadNotes()).toHaveLength(0);
  });

  test("after a review FAIL the card text is unchanged and the ask goes to the tech lead with the decision", async () => {
    const r = rig();
    const id = r.ask();
    r.setAnswer({ card_text: NEW });
    r.setVerdict("FAIL");
    expect(await r.run(id)).toBe("done");
    expect(r.card()).toBe(OLD);
    expect(r.answersFrom(id)).toEqual([]);
    const notes = r.leadNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain(NEXT);
    expect(notes[0]?.text).toContain("bad point");
    expect(r.store.pendingMessages(["tl:p"]).some((m) => m.id === id)).toBe(true);
  });

  test("an edit made during the review survives a PASS: the proposal is stale and the tech lead gets the decision and the findings", async () => {
    const r = rig();
    const id = r.ask();
    r.setAnswer({ card_text: NEW });
    const concurrent = `${OLD}\nA person added this line.\n`;
    r.during(() => {
      r.fake.descriptions.set("A-1", concurrent);
    });
    expect(await r.run(id)).toBe("done");
    expect(r.card()).toBe(concurrent);
    expect(r.answersFrom(id)).toEqual([]);
    const notes = r.leadNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toContain(NEXT);
    expect(notes[0]?.text).toContain("changed");
  });
});

describe("an edit while the decider runs", () => {
  test("survives: the card stays and the tech lead gets the decision", async () => {
    const r = rig();
    const id = r.ask();
    r.setAnswer({ card_text: NEW });
    const concurrent = `${OLD}\nA person added this line.\n`;
    r.whileDeciding(() => {
      r.fake.descriptions.set("A-1", concurrent);
    });
    expect(await r.run(id)).toBe("done");
    expect(r.card()).toBe(concurrent);
    expect(r.answersFrom(id)).toEqual([]);
    expect(r.leadNotes()[0]?.text).toContain(NEXT);
    expect(r.leadNotes()[0]?.text).toContain("concurrent edit");
  });
});

describe("what the decider does not settle goes to the tech lead", () => {
  test("a grant goes to the chief of staff, not to the tech lead and not to the worker", async () => {
    const r = rig();
    const id = r.ask();
    r.setAnswer({ grants: ["spend"] });
    expect(await r.run(id)).toBe("done");
    expect(r.answersFrom(id)).toEqual([]);
    expect(r.texts("em").join("\n")).toContain("spend");
    expect(r.leadNotes()).toHaveLength(0);
    // The tech lead is not woken for the ask, and the worker is still waiting for an answer.
    expect(r.store.pendingMessages(["tl:p"])).toHaveLength(0);
  });

  const unsettled: [string, Answer][] = [
    ["pass_up", { outcome: "pass_up" }],
    ["refused", { changes: ["src/nothing-names-this.ts"] }],
  ];
  for (const [name, change] of unsettled) {
    test(`${name} goes to the tech lead with the decision`, async () => {
      const r = rig();
      const id = r.ask();
      r.setAnswer(change);
      expect(await r.run(id)).toBe("done");
      expect(r.answersFrom(id)).toEqual([]);
      expect(
        r
          .leadNotes()
          .map((m) => m.text)
          .join("\n"),
      ).toContain(NEXT);
      expect(r.store.pendingMessages(["tl:p"]).some((m) => m.id === id)).toBe(true);
      expect(r.everyText()).not.toContain(NOTICED);
    });
  }

  test("a failed session goes to the tech lead and costs its limit", async () => {
    const r = rig();
    const id = r.ask();
    r.setFail();
    expect(await r.run(id, 0.8)).toBe("failed");
    expect(r.answersFrom(id)).toEqual([]);
    const failed = r.store.eventsOfKind("block.decider").filter((e) => e.data.state === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data.cost_usd).toBe(0.8);
    expect(r.store.pendingMessages(["tl:p"]).some((m) => m.id === id)).toBe(true);
  });

  test("a block over the daily limit starts no unit and stays with the tech lead", async () => {
    const r = rig({ daily: 0.4 });
    const id = r.ask();
    r.step();
    expect(r.launched).toHaveLength(0);
    expect(r.store.pendingMessages(["tl:p"]).some((m) => m.id === id)).toBe(true);
  });
});

describe("the unit of an ask", () => {
  test("the tech lead is not woken for an ask while its unit runs", () => {
    const r = rig();
    const id = r.ask();
    r.step();
    expect(r.launched).toHaveLength(1);
    expect(r.launched[0]).toContain("block-decider run --ask");
    expect(deciderHolds(r.store, id, r.clock.now())).toBe(true);
  });

  test("a unit that is live with no result past UNIT_MAX_MS releases its ask on the next pass", () => {
    const r = rig();
    const id = r.ask();
    r.step();
    r.clock.advance(unitMaxMs() + MIN);
    expect(deciderHolds(r.store, id, r.clock.now())).toBe(false);
    r.step();
    const failed = r.store.eventsOfKind("block.decider").filter((e) => e.data.state === "failed");
    expect(failed.map((e) => e.data.ask)).toEqual([id]);
    expect(failed[0]?.data.reason).toContain("time limit");
  });

  test("a unit that ended with no result releases its ask", () => {
    const r = rig();
    const id = r.ask();
    r.step();
    r.clock.advance(5 * MIN);
    r.setUnit("dead");
    r.step();
    expect(deciderHolds(r.store, id, r.clock.now())).toBe(false);
    const failed = r.store.eventsOfKind("block.decider").filter((e) => e.data.state === "failed");
    expect(failed[0]?.data.reason).toContain("no result");
  });

  test("the fourth block of a card with 3 acted decisions starts no decider", async () => {
    const r = rig({ daily: 10 });
    for (let i = 0; i < 3; i++) {
      const id = r.ask(`block ${i}`);
      expect(await r.run(id)).toBe("done");
      r.clock.advance(MIN);
    }
    const fourth = r.ask("block 4");
    r.step();
    expect(r.launched).toHaveLength(0);
    expect(r.store.pendingMessages(["tl:p"]).some((m) => m.id === fourth)).toBe(true);
  });

  test("with no block_decider in the config no unit starts and the tech lead is woken as today", () => {
    const r = rig({ configured: false });
    const id = r.ask();
    r.step();
    expect(r.launched).toHaveLength(0);
    expect(r.store.pendingMessages(["tl:p"]).some((m) => m.id === id)).toBe(true);
    expect(deciderHolds(r.store, id, r.clock.now())).toBe(false);
  });
});
