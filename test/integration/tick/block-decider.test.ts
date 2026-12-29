/**
 * The block decider on a scratch store and scratch git repos, with a stand-in model and a
 * stand-in transport: the tick step starts one unit for a new block, the unit reads the worktree
 * of the worker (committed and uncommitted changes) without writing to it, the daily cost limit
 * holds, and the decision goes to the worker as an answer.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { collectBlockInput } from "../../../src/poll/block-input.ts";
import { localTransport, type Transport } from "../../../src/remote/transport.ts";
import type { GroomUnits } from "../../../src/tick/groom-unit.ts";
import { boundedGitIn } from "../../helpers/bounded-git.ts";
import { budget } from "../../helpers/budget.ts";
import { loose } from "../../helpers/loose.parser.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(budget({ git: 12 }));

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
const MIN = 60_000;
const HOUR = 60 * MIN;
const ENG = "11111111-1111-4111-8111-111111111111";
const TL = "33333333-3333-4333-8333-333333333333";
const CARD = "mox-1";
const NEXT = "SHADOW-NEXT-STEP";
const CARD_TEXT =
  "# Card\n\n## Goal\n\nMake the parser fast.\n\nThe one condition: it never drops a line.\n\n## Decided\n\nD1 | scope: src/a.ts | topic: parser | reason: the parser lives here\n\n## Acceptance criteria\n\nC1 | kind: unit | repo: r | run: `bun test` | output: /out/x | assert: it passes\n";

type Seen = { files: Record<string, string>; checkout: Record<string, string> };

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

/** The files of the input folder and the files of the checkout, apart. */
function split(all: Record<string, string>): Seen {
  const entries = Object.entries(all);
  return {
    files: Object.fromEntries(entries.filter(([k]) => k.startsWith(".devd-block"))),
    checkout: Object.fromEntries(entries.filter(([k]) => !k.startsWith(".devd-block"))),
  };
}

const ANSWER = {
  outcome: "act",
  next_step: NEXT,
  why: "the parser file says so",
  evidence: ["src/a.ts:1"],
  affected: [],
  changes: ["src/a.ts"],
  card_text: "",
  grants: [],
  sure: true,
  wider_reason: "",
  noticed: [],
};

async function world(o: { daily?: number } = {}) {
  need(tickMod);
  const root = tempDir();
  const home = join(root, ".devd");
  mkdirSync(home);
  const repo = join(root, "repo");
  mkdirSync(repo);
  await boundedGitIn(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "src.txt"), "base\n");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 0;\n");
  await boundedGitIn(repo, "add", ".");
  await boundedGitIn(repo, "commit", "-q", "-m", "base");
  // The worker worktree: one committed change, one uncommitted change, one untracked file.
  const work = join(root, "work");
  await boundedGitIn(repo, "worktree", "add", "-q", "-b", "card", work);
  writeFileSync(join(work, "src", "a.ts"), "export const a = COMMITTED_CHANGE;\n");
  await boundedGitIn(work, "commit", "-q", "-am", "committed");
  writeFileSync(join(work, "src.txt"), "UNCOMMITTED_CHANGE\n");
  writeFileSync(join(work, "notes.txt"), "untracked\n");
  const base = await boundedGitIn(repo, "rev-parse", "HEAD");
  const tree = await boundedGitIn(repo, "rev-parse", "HEAD^{tree}");
  const config: Config = Config.parse({
    projects: { proj: { repo }, other: { repo } },
    model_registry: [
      { alias: "opus", provider: "anthropic", model: "claude-opus-5-5" },
      { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
    ],
    reviewers: { decision: [{ tool: "claude", model: "sonnet" }] },
    answerer: { model: "sonnet" },
    block_decider: { projects: ["proj"], daily_usd: o.daily ?? 2 },
  });
  const clock = new FakeClock(T0);
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const seat = (id: string, name: string, role: "engineer" | "tl", project = "proj") =>
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: CARD,
      project,
      machine: "w1",
      runtime: "claude",
      handle: id,
      cwd: work,
      status: "running",
      started_at: T0 - 1,
      launch_model: "opus",
    });
  seat(ENG, "eng", "engineer");
  seat(TL, "tl:proj", "tl");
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
      result: { head_commit: base },
    },
    "static",
  );
  const ask = (text = "Stuck on the parser", to = "tl:proj"): number =>
    store.addMessage({ kind: "session-ask", type: "ask", from: ENG, to, text, card_id: CARD });
  const seen: Seen[] = [];
  let cost: number | undefined = 0.2;
  let fail = false;
  const reviewer: ReviewerFactory = (d) => ({
    model: d.model,
    readsCheckout: true,
    async review(_prompt, options) {
      if (options?.checkout === undefined) throw new Error("no checkout");
      seen.push(split(readAll(options.checkout)));
      if (fail) return err({ kind: "process-failed", detail: "stand-in failure", usage: null });
      return ok({
        message: JSON.stringify(ANSWER),
        usage: {
          input_tokens: 10,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 5,
        },
        structured: ANSWER,
        ...(cost === undefined ? {} : { cost_usd: cost }),
      });
    },
  });
  const logger = new MemoryLogger(clock);
  const local = localTransport({ clock, logger });
  // The stand-in transport runs the git commands of the "machine w1" on this machine.
  const same: Transport = { exec: (_m, argv, opts) => local.exec("w1", argv, opts) };
  const silent: Transport = {
    exec: async () => err({ kind: "unreachable", detail: "no answer from w1" }),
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
  const dump = (sql: string): string => {
    const d = new Database(db, { readonly: true });
    try {
      return JSON.stringify(d.query(sql).all());
    } finally {
      d.close();
    }
  };
  const unitRun = (transport: Transport, budgetUsd = 1.5) =>
    runBlockDecision(
      {
        store,
        config,
        home,
        reviewer,
        transport,
        clock,
        logger,
        rows: [],
        decisions: "# Decisions\nUse bun.\n",
        card: { shell: loose<CliDeps>({ env: {} }), review: async () => 1 },
      },
      lastAsk(),
      budgetUsd,
    );
  let latest = 0;
  const lastAsk = () => latest;
  const newAsk = (text?: string, to?: string) => {
    latest = ask(text, to);
    return latest;
  };
  const launched: { args: readonly string[] }[] = [];
  const units: GroomUnits = {
    platform: "linux",
    launch: (r) => {
      launched.push({ args: r.args });
      return true;
    },
    list: () => 0,
    active: () => "live",
  };
  const step = (c: Config = config) =>
    blockDeciderStep({
      config: c,
      store,
      env: { DEVD_HOME: home },
      life: { clock },
      groomUnits: units,
    });
  const state = (work2 = work) => boundedGitIn(work2, "status", "--porcelain");
  return {
    store,
    clock,
    config,
    newAsk,
    seen,
    unitRun,
    same,
    silent,
    step,
    launched,
    count,
    dump,
    work,
    state,
    home,
    setCost: (c: number | undefined) => {
      cost = c;
    },
    setFail: (f: boolean) => {
      fail = f;
    },
    reviewer,
    logger,
    deciderEvents: (kind: string) =>
      store.eventsOfKind(kind).filter((e) => e.data.mode === "decider"),
  };
}

describe("block decider", () => {
  test("a new block of a listed project starts one unit, and a second pass starts no second", async () => {
    const w = await world();
    w.newAsk();
    w.step();
    expect(w.launched).toHaveLength(1);
    expect(w.launched[0]?.args.join(" ")).toContain("block-decider run --ask");
    w.step();
    w.newAsk("another block");
    w.step();
    expect(w.launched).toHaveLength(1);
  });

  test("an unlisted project, an old block and a config with no setting start none", async () => {
    const w = await world();
    w.store.insertSession({
      session_id: "44444444-4444-4444-8444-444444444444",
      name: "eng2",
      role: "engineer",
      card_id: CARD,
      project: "other",
      machine: "w1",
      runtime: "claude",
      handle: "x",
      cwd: w.work,
      status: "running",
      started_at: T0 - 1,
      launch_model: "opus",
    });
    w.store.addMessage({
      kind: "session-ask",
      type: "ask",
      from: "44444444-4444-4444-8444-444444444444",
      to: "tl:other",
      text: "unlisted",
      card_id: CARD,
    });
    w.step();
    expect(w.launched).toHaveLength(0);
    w.newAsk();
    w.clock.advance(2 * HOUR + MIN);
    w.step();
    expect(w.launched).toHaveLength(0);
    w.clock.advance(-0);
    w.newAsk("fresh");
    const { block_decider: _off, ...rest } = w.config;
    w.step(rest);
    expect(w.launched).toHaveLength(0);
    w.step();
    expect(w.launched).toHaveLength(1);
  });

  test("the decider reads the committed and the uncommitted change; the worktree stays the same", async () => {
    const w = await world();
    const id = w.newAsk();
    const before = await w.state();
    const head = await boundedGitIn(w.work, "rev-parse", "HEAD");
    const messages = w.count("SELECT COUNT(*) AS n FROM messages");
    const sessions = w.dump("SELECT * FROM sessions ORDER BY session_id");
    expect(await w.unitRun(w.same)).toBe("done");
    const seen = w.seen[0];
    const diff = seen?.files[".devd-block/diff.patch"] ?? "";
    expect(diff).toContain("COMMITTED_CHANGE");
    expect(diff).toContain("UNCOMMITTED_CHANGE");
    expect(seen?.files[".devd-block/untracked.txt"]).toContain("notes.txt");
    expect(seen?.checkout["src/a.ts"]).toBe("export const a = COMMITTED_CHANGE;\n");
    expect(seen?.checkout["src.txt"]).toBe("UNCOMMITTED_CHANGE\n");
    // The read wrote nothing on the worker.
    expect(await w.state()).toBe(before);
    expect(await boundedGitIn(w.work, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(w.work, "src.txt"), "utf8")).toBe("UNCOMMITTED_CHANGE\n");
    const ev = w.deciderEvents("block.decision");
    expect(ev).toHaveLength(1);
    expect(ev[0]?.data.ask).toBe(id);
    expect(ev[0]?.data.no_diff).toBe(false);
    // The worker gets one answer from the decider; the session rows are the same.
    expect(w.count("SELECT COUNT(*) AS n FROM messages")).toBe(messages + 1);
    expect(w.store.answerTo(id)?.from_addr).toBe("decider");
    expect(w.dump("SELECT * FROM sessions ORDER BY session_id")).toBe(sessions);
    // The next block input of the card holds the decision.
    const later = w.store.getMessage(w.newAsk("a later block"));
    if (later === null) throw new Error("no ask");
    w.clock.advance(MIN);
    const input = await collectBlockInput(
      { store: w.store, projects: {}, decisions: null, run: { clock: w.clock, logger: w.logger } },
      later,
    );
    if ("skip" in input) throw new Error(input.skip);
    expect(input.text).toContain(NEXT);
  });

  test("a transport that does not answer gives a missing diff with the reason, and a decision", async () => {
    const w = await world();
    w.newAsk();
    expect(await w.unitRun(w.silent)).toBe("done");
    const e = w.deciderEvents("block.decision")[0];
    expect(e?.data.no_diff).toBe(true);
    const input = String(e?.data.input);
    expect(input).toContain("diff.patch, missing");
    expect(input).toContain("no answer from w1");
  });

  test("a failed session with no known cost counts with its full limit", async () => {
    const w = await world();
    w.newAsk();
    w.setFail(true);
    expect(await w.unitRun(w.same, 0.8)).toBe("failed");
    const failed = w.store.eventsOfKind("block.decider").filter((e) => e.data.state === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.data.cost_usd).toBe(0.8);
    // 2 - 0.8 = 1.2 is left: the next ask still starts a unit, with the limit 1.2.
    w.newAsk("next");
    w.step();
    expect(w.launched).toHaveLength(1);
    expect(w.launched[0]?.args.join(" ")).toContain("--budget-usd 1.2000");
  });

  test("with less than 0.50 USD left no unit starts", async () => {
    const w = await world({ daily: 0.6 });
    w.newAsk();
    w.setCost(0.2);
    expect(await w.unitRun(w.same)).toBe("done");
    w.newAsk("next");
    w.step();
    expect(w.launched).toHaveLength(0);
    expect(w.store.eventsOfKind("block.decider").some((e) => e.data.state === "skipped")).toBe(
      true,
    );
  });

  test("the day's cost counts decider decisions and failed sessions only, of the UTC day", async () => {
    const w = await world();
    const { store, clock } = w;
    // The prior UTC day, and a replay cost of today: each over 2 USD, none counted.
    clock.advance(-13 * HOUR);
    store.appendEvent("block.decision", { mode: "decider", ask: 901, cost_usd: 2.5 });
    clock.advance(13 * HOUR + MIN);
    store.appendEvent("block.decision", { mode: "replay", ask: 902, cost_usd: 2.5 });
    store.appendEvent("block.decision", { mode: "decider", ask: 903, cost_usd: 0.6 });
    store.appendEvent("block.decision", { mode: "decider", ask: 904, cost_usd: 0.5 });
    w.newAsk();
    w.step();
    expect(w.launched).toHaveLength(1);
    expect(w.launched[0]?.args.join(" ")).toContain("--budget-usd 0.9000");
  });
});
