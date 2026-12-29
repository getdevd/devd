import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import * as configMod from "../../../src/core/config.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import * as kinds from "../../../src/core/message-kinds.ts";
import { err, ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import * as fallbackMod from "../../../src/gates/review/fallback.ts";
import type { ReviewerError, ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import * as reviewerMod from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const { Config, reviewersOf } = configMod;
const { fallbackReviewer } = fallbackMod;
const { isRateLimited } = reviewerMod;

/** The new code, loaded here so a base without it fails by assertion and not by import. */
const quotaResetOf = (...args: Parameters<typeof reviewerMod.quotaResetOf>) => {
  expect(reviewerMod.quotaResetOf).toBeDefined();
  return reviewerMod.quotaResetOf(...args);
};
const notice = async () => {
  const m = await import("../../../src/gates/review/fallback-notice.ts").catch(() => null);
  expect(m?.fallbackNotice).toBeDefined();
  if (m === null) throw new Error("fallback-notice missing");
  return m.fallbackNotice;
};

const CODEX =
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Dec 12th, 2026 11:26 AM.";
const CLAUDE = "You've hit your limit ∙ resets 3pm (UTC)";
const failed = (detail: string, stderr?: string): ReviewerError => ({
  kind: "process-failed",
  detail,
  usage: null,
  ...(stderr === undefined ? {} : { stderr }),
});

test("isRateLimited takes a tool's usage-limit text in the detail or the stderr", () => {
  expect(isRateLimited(failed(CODEX))).toBe(true);
  expect(isRateLimited(failed(CLAUDE))).toBe(true);
  expect(isRateLimited(failed("429 Too Many Requests"))).toBe(true);
  expect(isRateLimited(failed("process failed: exit 1"))).toBe(false);
  expect(isRateLimited(failed("process failed: exit 1", CODEX))).toBe(true);
  expect(isRateLimited({ kind: "no-message", detail: CODEX })).toBe(false);
});

test("quotaResetOf reads the reset time a quota text states", () => {
  const now = new Date("2026-12-07T00:00:00Z");
  expect(quotaResetOf(CODEX, now, "UTC")?.toISOString()).toBe("2026-12-12T11:26:00.000Z");
  expect(quotaResetOf(CLAUDE, now, "UTC")?.toISOString()).toBe("2026-12-07T15:00:00.000Z");
  expect(quotaResetOf("429 Too Many Requests", now, "UTC")).toBeNull();
});

test("reviewersOf appends the other tool to a list of one tool", () => {
  const of = (c: object) => reviewersOf(Config.parse(c), "code");
  expect(of({ reviewers: { default: [{ tool: "codex" }] } })).toEqual([
    { tool: "codex", model: null },
    { tool: "claude", model: null },
  ]);
  expect(of({ reviewers: { default: [{ tool: "claude" }] } })).toEqual([
    { tool: "claude", model: null },
    { tool: "codex", model: null },
  ]);
  const both = [{ tool: "codex" }, { tool: "claude" }];
  expect(of({ reviewers: { default: both } })).toEqual([
    { tool: "codex", model: null },
    { tool: "claude", model: null },
  ]);
  expect(of({ review_tool: "codex", review_model: "gpt-6.2-sol" })[0]).toEqual({
    tool: "codex",
    model: "gpt-6.2-sol",
  });
});

/** A factory whose codex reviewer is out of quota (in stderr) and whose claude answers. */
function quotaFactory(): ReviewerFactory {
  return (deps) => ({
    model: deps.model,
    readsCheckout: deps.tool === "codex",
    review: async () =>
      deps.tool === "codex"
        ? err(failed("process failed: exit 1", CODEX))
        : ok({ message: "ok", usage: null }),
  });
}

test("a quota-stopped first reviewer moves the review to the second, for spec and code", async () => {
  for (const kind of ["spec", "code"]) {
    const clock = new FakeClock(0);
    const logger = new MemoryLogger(clock);
    const slots = reviewersOf(
      Config.parse({ reviewers: { default: [{ tool: "codex" }] } }),
      "code",
    );
    const reviewer = fallbackReviewer(kind, slots, quotaFactory(), { clock, logger });
    expect(reviewer.readsCheckout).toBe(false);
    const res = await reviewer.review("p");
    expect(res.ok && res.value.by?.tool).toBe("claude");
    const lines = logger.lines.filter((l) => l.kind === "review_fallback");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ review: kind, reason: "rate-limited" });
  }
});

function openStore() {
  const home = tempDir();
  const s = Store.open(join(home, "devd.db"), new FakeClock(1));
  if (!s.ok) throw new Error(s.error.kind);
  return s.value;
}

test("one review-fallback message per UTC day, whatever the kind of review", async () => {
  expect(kinds.MessageKind.options).toContain("review-fallback");
  const fallbackNotice = await notice();
  const store = openStore();
  const slots = reviewersOf(Config.parse({ reviewers: { default: [{ tool: "codex" }] } }), "code");
  const run = async (kind: string, at: string) => {
    const clock = new FakeClock(Date.parse(at));
    const logger = new MemoryLogger(clock);
    const reviewer = fallbackReviewer(kind, slots, quotaFactory(), {
      clock,
      logger,
      notice: fallbackNotice(store, clock),
    });
    await reviewer.review("p");
  };
  await run("spec", "2026-12-07T01:00:00Z");
  await run("code", "2026-12-07T20:00:00Z");
  await run("code", "2026-12-08T01:00:00Z");
  const sent = store.messagesOf(["em"]);
  const notes = sent.filter((m) => m.message_kind === "review-fallback");
  expect(notes).toHaveLength(2);
  expect(notes[0]?.text).toContain("codex:latest");
  // The codex text has no zone: its reset is read in the machine's own, as the notice does.
  const reset = quotaResetOf(CODEX, new Date(0))?.toISOString().slice(0, 16);
  expect(notes[0]?.text).toContain(`${reset}Z`);
  expect(notes[0]?.text).toContain("claude:latest");
  expect(notes[0]?.text).toContain("no spend question is needed");
  store.close();
});

test("the spec entry point returns the rate-limited exit for a quota text in stderr", async () => {
  for (const text of [CODEX, CLAUDE]) {
    const home = tempDir();
    mkdirSync(join(home, ".devd"));
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({ connections: {}, projects: {} }),
    );
    const dir = checkoutDir();
    const path = join(dir, "draft");
    writeFileSync(
      path,
      "draft\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
    );
    const reviewer = new FakeSpecReviewer(() => err(failed("process failed: exit 1", text)));
    let errText = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home },
      cwd: dir,
      out: () => {},
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("no tracker");
      },
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    const code = await main(["review", "spec", path, "--card", "A-1"], deps);
    expect(code).toBe(6);
    expect(errText).toContain("rate limited");
  }
});

test("the HQ op that a worker calls keeps one message per UTC day", async () => {
  const { HQ_OPS } = await import("../../../src/cli/hq-ops.ts");
  const op = HQ_OPS.reviewFallbackNotice;
  expect(op).toBeDefined();
  const store = openStore();
  const tell = (at: string) => ({
    review: "code",
    stopped: "codex:latest",
    until: null,
    answered: "claude:latest",
    at: Date.parse(at),
  });
  const caller: Parameters<NonNullable<typeof op>["run"]>[2] = {
    from: "owner",
    owned: [],
    kind: "owner",
    sessionId: null,
  };
  const config = Config.parse({ connections: {}, projects: {} });
  expect(op?.run(store, tell("2026-12-07T01:00:00Z"), caller, config)).toBe(true);
  expect(op?.run(store, tell("2026-12-07T23:00:00Z"), caller, config)).toBe(false);
  expect(op?.run(store, tell("2026-12-08T00:00:00Z"), caller, config)).toBe(true);
  const notes = store.messagesOf(["em"]).filter((m) => m.message_kind === "review-fallback");
  expect(notes).toHaveLength(2);
  expect(notes[0]?.text).toContain("until unknown");
  store.close();
});
