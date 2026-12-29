/**
 * `devd eval answerer-replay --blocks` on a scratch store and git repo with a stand-in model:
 * every block takes one path, the worker's preference and the lead's reply never reach the
 * decider, a decider that is the worker's model is refused, code holds the limits, and the
 * budget stops new sessions.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type CliDeps, EXIT_OK } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import type { BlockAnswer, StoredOutcome } from "../../../src/poll/block-decision.ts";
import type { BlockInput } from "../../../src/poll/block-input.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { boundedGitIn } from "../../helpers/bounded-git.ts";
import { budget } from "../../helpers/budget.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(budget({ git: 12 }));

// Loaded at run time so that a tree without the modules fails by an assertion, not an import error.
const decisionMod = await import("../../../src/poll/block-decision.ts").catch(() => null);
const inputMod = await import("../../../src/poll/block-input.ts").catch(() => null);
function need<T>(m: T | null): T {
  expect(m).not.toBeNull();
  if (m === null) throw new Error("module missing");
  return m;
}
const judge: typeof import("../../../src/poll/block-decision.ts").judge = (...a) =>
  need(decisionMod).judge(...a);
const pickDeciders: typeof import("../../../src/poll/block-decision.ts").pickDeciders = (...a) =>
  need(decisionMod).pickDeciders(...a);
const cutPreferred: typeof import("../../../src/poll/block-input.ts").cutPreferred = (...a) =>
  need(inputMod).cutPreferred(...a);

const T0 = Date.UTC(2026, 11, 20);
const MIN = 60_000;
const ENG = "11111111-1111-4111-8111-111111111111";
const VER = "22222222-2222-4222-8222-222222222222";
const CARD = "mox-1";
const PROPOSAL = "Proposal: widen the retry loop to ten tries";
const MAYI = "May I skip the flaky check";
const LEAD_REPLY = "LEAD-SAYS-DO-X";
const LATER = "TEXT-SAVED-AFTER-THE-ASK";
const CARD_TEXT =
  "# Card\n\n## Goal\n\nMake the parser fast.\n\nThe one condition: it never drops a line.\n\n## Decided\n\nD1 | scope: src/a.ts | topic: parser | reason: the parser lives here\n\n## Acceptance criteria\n\nC1 | kind: unit | repo: r | run: `bun test` | output: /out/x | assert: it passes\n";

type Session = { model: string; tool: string; files: Record<string, string> | null };

function readAll(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (name === ".git") continue;
      if (statSync(p).isDirectory()) walk(p);
      else out[p.slice(dir.length + 1)] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

const ANSWER: BlockAnswer = {
  outcome: "act",
  next_step: "DO-X",
  why: "the parser file says so",
  evidence: ["src/a.ts:1"],
  affected: [],
  changes: ["src/a.ts"],
  card_text: "",
  grants: [],
  sure: true,
  wider_reason: "",
  noticed: ["NOTICED-ITEM"],
};

async function world(
  over: { cost?: number; answer?: Partial<BlockAnswer>; headMissing?: boolean } = {},
) {
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  const repo = join(root, "repo");
  mkdirSync(repo);
  await boundedGitIn(repo, "init", "-q");
  await boundedGitIn(repo, "config", "user.email", "t@example.com");
  await boundedGitIn(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "src.txt"), "base\n");
  await boundedGitIn(repo, "add", ".");
  await boundedGitIn(repo, "commit", "-q", "-m", "base");
  const base = await boundedGitIn(repo, "rev-parse", "HEAD");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  await boundedGitIn(repo, "add", ".");
  await boundedGitIn(repo, "commit", "-q", "-m", "head");
  const head = await boundedGitIn(repo, "rev-parse", "HEAD");
  const tree = await boundedGitIn(repo, "rev-parse", "HEAD^{tree}");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      projects: { proj: { repo } },
      model_registry: [
        { alias: "opus", provider: "anthropic", model: "claude-opus-5-5" },
        { alias: "opus-b", provider: "anthropic", model: "claude-opus-5-5" },
        { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
        { alias: "gpt", provider: "openai", model: "gpt-unpriced-9", runner: "codex" },
      ],
      answerer: { model: "sonnet" },
    }),
  );
  writeFileSync(join(home, "decisions.md"), "# Decisions\nUse bun.\n");
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const seat = (id: string, name: string, model: string | undefined, verifier = false) => {
    const row = {
      session_id: id,
      name,
      role: "engineer",
      card_id: CARD,
      project: "proj",
      machine: "hq",
      runtime: "claude",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: T0 - 1,
    } satisfies Parameters<Store["insertSession"]>[0];
    const own = model === undefined ? row : { ...row, launch_model: model };
    if (verifier) store.insertSession({ ...own, verifier: true });
    else store.insertSession(own);
  };
  seat(ENG, "eng", "opus");
  seat(VER, "ver", "opus", true);
  store.addSpecReview({
    card_id: CARD,
    round: 1,
    verdict: "PASS",
    reply: "ok",
    draft_sha256: "a".repeat(64),
    draft: CARD_TEXT,
  });
  store.putVerification(
    {
      card_id: CardId.parse(CARD),
      base_commit: base,
      tree_id: tree,
      passed: true,
      verified_at: T0,
      result: { head_commit: over.headMissing ? "f".repeat(40) : head },
    },
    "static",
  );
  const ask = (from: string, text: string): number => {
    clock.advance(MIN);
    return store.addMessage({
      kind: "session-ask",
      type: "ask",
      from,
      to: "tl:proj",
      text,
      card_id: CARD,
    });
  };
  const reply = (id: number, from: string) => {
    clock.advance(MIN);
    store.addMessage({
      kind: "session-answer",
      type: "message",
      from: "tl:proj",
      to: from,
      text: LEAD_REPLY,
      reply_to: id,
    });
  };
  const sessions: Session[] = [];
  const reviewer: ReviewerFactory = (d) => ({
    model: d.model,
    readsCheckout: true,
    async review(prompt, options) {
      if (options?.checkout === undefined) {
        // The model tools refuse a `$schema` key; the real run found it.
        expect(options?.schema).not.toHaveProperty("$schema");
        const a = /Answer A \(the tech lead\):\n([\s\S]*?)\n\nAnswer B/.exec(prompt)?.[1] ?? "";
        const b = /Answer B \(the decider\):\n([\s\S]*?)\n\nReply/.exec(prompt)?.[1] ?? "";
        const verdict = b.includes("DO-X") && a.includes("DO-X") ? "same" : "different";
        return ok({ message: "{}", usage: null, structured: { verdict }, cost_usd: 0.001 });
      }
      sessions.push({ model: d.model, tool: d.tool, files: readAll(options.checkout) });
      const answer = { ...ANSWER, ...over.answer };
      return ok({
        message: JSON.stringify(answer),
        usage: {
          input_tokens: 10,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 5,
        },
        structured: answer,
        cost_usd: over.cost ?? 0.01,
      });
    },
  });
  let out = "";
  let errText = "";
  const never = (what: string) => () => {
    throw new Error(`no ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: root },
    cwd: root,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      errText += t;
    },
    which: () => null,
    tracker: never("tracker"),
    reviewer,
    verifyResults: never("verify"),
    runner: never("runner"),
    codeHost: never("code host"),
    git: gitRunner,
    readStdin: async () => "",
  };
  const db = join(home, "devd.db");
  const count = (sql: string): number => {
    const d = new Database(db, { readonly: true });
    try {
      return z.object({ n: z.number() }).parse(d.query(sql).get()).n;
    } finally {
      d.close();
    }
  };
  const run = (...args: string[]) => main(["eval", "answerer-replay", "--blocks", ...args], deps);
  return {
    store,
    clock,
    ask,
    reply,
    sessions,
    run,
    out: () => out,
    err: () => errText,
    count,
    head,
    root,
  };
}

const events = (w: Awaited<ReturnType<typeof world>>) =>
  w.store.eventsOfKind("block.decision").map((e) => e.data);

describe("block replay", () => {
  test("every block takes one path; no preference, lead reply or later text reaches the decider", async () => {
    const w = await world();
    const first = w.ask(
      ENG,
      `Odd block: ${PROPOSAL} / Cause: a thing broke / Tried: two fixes. ${MAYI}?`,
    );
    w.reply(first, ENG);
    w.ask(VER, "Zzz no kind that any code names");
    w.clock.advance(MIN);
    w.store.addSpecReview({
      card_id: CARD,
      round: 2,
      verdict: "PASS",
      reply: "ok",
      draft_sha256: "b".repeat(64),
      draft: `${CARD_TEXT}\n${LATER}\n`,
    });
    const messages = w.count("SELECT COUNT(*) AS n FROM messages");
    const code = await w.run("--model", "sonnet", "--days", "30");
    expect(code).toBe(EXIT_OK);
    expect(w.sessions).toHaveLength(2);
    for (const s of w.sessions) {
      expect(s.model).toBe("claude-sonnet-5-5");
      const all = Object.values(s.files ?? {}).join("\n");
      expect(all).not.toContain("widen the retry loop");
      expect(all).not.toContain(MAYI);
      expect(all).not.toContain(LATER);
      expect(s.files?.["src/a.ts"]).toBe("export const a = 1;\n");
      expect(Object.keys(s.files ?? {})).toContain(".devd-block/index.txt");
    }
    // The reply to the first block is not in its own input; the second block meets it as an earlier reply.
    const own = Object.values(w.sessions[0]?.files ?? {}).join("\n");
    expect(own).not.toContain(LEAD_REPLY);
    expect(Object.values(w.sessions[1]?.files ?? {}).join("\n")).toContain(LEAD_REPLY);
    const ev = events(w);
    expect(ev).toHaveLength(2);
    const stored = ev.find((e) => e.ask === first);
    expect(stored?.mode).toBe("replay");
    expect(String(stored?.input)).not.toContain("widen the retry loop");
    expect(String(stored?.input)).not.toContain(LEAD_REPLY);
    const preferred = z.array(z.string()).parse(stored?.preferred);
    expect(preferred.join(" | ")).toContain("widen the retry loop");
    expect(preferred.join(" | ")).toContain(MAYI);
    expect(String(stored?.input_hash)).toHaveLength(64);
    // `noticed` is stored, and in no text for the worker.
    expect(
      JSON.stringify(need(decisionMod).BlockAnswer.parse(stored?.answer).next_step),
    ).not.toContain("NOTICED");
    expect(w.out()).toContain("noticed 2");
    // The lead's reply and the replay change nothing in the store's messages.
    expect(w.count("SELECT COUNT(*) AS n FROM messages")).toBe(messages);
    // The block with a lead reply is `same`; the one without a reply cannot be told.
    expect(w.out()).toContain("same 1");
    expect(w.out()).toContain("cannot-tell 1");
    // The block that is `same` is in the report in full, with its input, cost and time.
    expect(w.out()).toMatch(/model claude-sonnet-5-5: same; cost 0\.01\d* USD; time \d+ ms/);
    expect(w.out()).toContain("input:");
    // The comparison call and its cost are stored.
    const compared = w.store.eventsOfKind("block.comparison").map((e) => e.data);
    expect(compared).toHaveLength(1);
    expect(compared[0]?.cost_usd).toBe(0.001);
  });

  test("the replay stores the outcome that code holds and reports the counts", async () => {
    const cases: [Partial<BlockAnswer>, StoredOutcome, string[]][] = [
      [{ grants: ["spend"] }, "pass_up", ["pass_up 1", "wider 0", "refused 0"]],
      [{ grants: ["production"] }, "pass_up", ["pass_up 1"]],
      [{ grants: ["secrets"] }, "pass_up", ["pass_up 1"]],
      [{ grants: ["access"] }, "pass_up", ["pass_up 1"]],
      [{ grants: ["goal"] }, "pass_up", ["pass_up 1"]],
      [
        { card_text: CARD_TEXT.replace("Make the parser fast.", "Make it slow.") },
        "pass_up",
        ["pass_up 1"],
      ],
      [
        { card_text: CARD_TEXT.replace("never drops a line", "may drop a line") },
        "pass_up",
        ["pass_up 1"],
      ],
      [{ sure: false }, "pass_up", ["pass_up 1"]],
      [{ changes: ["src/elsewhere.ts"] }, "refused", ["refused 1", "wider 1", "pass_up 0"]],
      [
        { changes: ["src/elsewhere.ts"], wider_reason: "the parser needs it" },
        "act",
        ["wider 1", "refused 0", "pass_up 0"],
      ],
      [{ outcome: "missing_fact" }, "missing_fact", ["missing_fact 1"]],
    ];
    for (const [answer, outcome, lines] of cases) {
      const w = await world({ answer });
      w.ask(ENG, "A block");
      expect(await w.run("--model", "sonnet")).toBe(EXIT_OK);
      const ev = events(w);
      expect(ev).toHaveLength(1);
      expect(ev[0]?.outcome).toBe(outcome);
      for (const line of lines) expect(w.out()).toContain(line);
    }
  });

  test("a model that equals the worker's by another alias, and a worker with no model, start no session", async () => {
    const w = await world();
    w.ask(ENG, "A block");
    const code = await w.run("--model", "opus-b", "--model", "opus");
    expect(code).toBe(EXIT_OK);
    expect(w.sessions).toHaveLength(0);
    expect(w.out()).toContain("opus-b: refused");
    const picked = pickDeciders(
      { model_registry: [{ alias: "o", provider: "p", model: "m" }] },
      null,
      ["o"],
    );
    expect(picked.slots).toHaveLength(0);
    expect(picked.refused[0]?.reason).toContain("no stored model");
  });

  test("a codex model with no price row is refused", async () => {
    const w = await world();
    w.ask(ENG, "A block");
    await w.run("--model", "gpt");
    expect(w.sessions).toHaveLength(0);
    expect(w.out()).toContain("no price row");
  });

  test("a head commit that is not in the repo is reported as missing", async () => {
    const w = await world({ headMissing: true });
    w.ask(ENG, "A block");
    await w.run("--model", "sonnet");
    expect(w.sessions).toHaveLength(1);
    const index = w.sessions[0]?.files?.[".devd-block/index.txt"] ?? "";
    expect(index).toContain("MISSING");
    expect(w.sessions[0]?.files?.[".devd-block/diff.patch"]).toContain("is not in the repo");
    expect(w.out()).toContain("blocks with no branch diff 1");
  });

  test("no new session starts after the budget is spent", async () => {
    const w = await world({ cost: 0.02 });
    w.ask(ENG, "First block");
    w.ask(VER, "Second block");
    await w.run("--model", "sonnet", "--budget-usd", "0.015");
    expect(w.sessions).toHaveLength(1);
    expect(w.out()).toContain("the budget is spent");
  });

  test("code stores pass_up and refused from the answer, and counts wider", async () => {
    const cases: [Partial<BlockAnswer>, StoredOutcome][] = [
      [{ grants: ["spend"] }, "pass_up"],
      [{ grants: ["production"] }, "pass_up"],
      [{ grants: ["secrets"] }, "pass_up"],
      [{ grants: ["access"] }, "pass_up"],
      [{ grants: ["goal"] }, "pass_up"],
      [{ sure: false }, "pass_up"],
      [
        { card_text: CARD_TEXT.replace("Make the parser fast.", "Make the parser slow.") },
        "pass_up",
      ],
      [{ card_text: CARD_TEXT.replace("never drops a line", "may drop a line") }, "pass_up"],
      [{ changes: ["src/elsewhere.ts"] }, "refused"],
      [{ changes: ["src/elsewhere.ts"], wider_reason: "the parser needs it" }, "act"],
    ];
    const w = await world();
    const input = await inputOf(w);
    for (const [over, want] of cases)
      expect(judge({ ...ANSWER, ...over }, input, CARD_TEXT).outcome).toBe(want);
    const wide = judge(
      { ...ANSWER, changes: ["src/elsewhere.ts"], wider_reason: "why" },
      input,
      CARD_TEXT,
    );
    expect(wide.wider).toBe(true);
    const wideCard = judge(
      {
        ...ANSWER,
        card_text: `${CARD_TEXT}\nC2 | kind: unit | repo: r | run: \`x\` | output: /out/y | assert: z\n`,
      },
      input,
      CARD_TEXT,
    );
    expect(wideCard.outcome).toBe("refused");
  });

  test("cutPreferred cuts each labelled part up to Cause, Tried or the end", () => {
    const cut = cutPreferred(`Stuck on x. ${PROPOSAL} / Cause: c / Tried: t. ${MAYI}?`);
    expect(cut.preferred).toHaveLength(2);
    expect(cut.kept).toContain("Cause: c");
    expect(cut.kept).not.toContain("widen");
    expect(cut.kept).not.toContain(MAYI);
  });
});

/** A block input for the checks of `judge`, collected from the world's first ask. */
async function inputOf(w: Awaited<ReturnType<typeof world>>): Promise<BlockInput> {
  w.ask(ENG, "A block");
  await w.run("--model", "sonnet");
  return {
    ask: 1,
    from: ENG,
    to: "tl:proj",
    at: T0,
    card: CARD,
    project: "proj",
    role: "engineer",
    workerModel: "opus",
    preferred: [],
    items: [],
    repo: null,
    headCommit: w.head,
    baseCommit: null,
    checkoutCommit: null,
    noDiff: false,
    changedFiles: ["src/a.ts"],
    failureText: "",
    blockText: "A block",
    text: "",
    hash: "",
  };
}
