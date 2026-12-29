/**
 * The launch proof report: the figures of a passing window, one failing window for each rule, the
 * acts that count as human action, and the three facts the report reads that devd now stores (the
 * pull request number of a merge, the tokens of an arbiter call, a prompt that a person typed).
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildProof, type ProofOptions, RULES } from "../../../scripts/launch-proof-report.ts";
import { Store } from "../../../src/core/store.ts";
import {
  CASES,
  FROM,
  fill,
  MILESTONE,
  SetClock,
  TO,
  type Tweak,
} from "../../helpers/launch-proof-window.ts";
import { tempDir } from "../../helpers/tmp.ts";

const H = 3_600_000;

/** The report of a window filled by the check script, with the options of its case. */
function proofOf(tweak: Tweak = {}, over: Partial<ProofOptions> = {}) {
  const clock = new SetClock();
  const opened = Store.open(join(tempDir("proof-"), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  try {
    fill(opened.value, clock, tweak);
    return buildProof(opened.value, {
      milestone: MILESTONE,
      from: FROM,
      to: TO,
      count: 2,
      ...over,
    });
  } finally {
    opened.value.close();
  }
}

describe("the passing window", () => {
  test("lists the figures of each issue and the totals, and ends with PASS", () => {
    const p = proofOf();
    expect(p.pass).toBe(true);
    expect(p.failed).toEqual([]);
    const lines = p.text.split("\n");
    expect(lines).toContain("  AGX-1  Done  tokens 415  minutes to merge 120.0  review rounds 1");
    expect(lines).toContain("  AGX-2  Done  tokens 415  minutes to merge 240.0  review rounds 1");
    expect(lines).toContain("Total tokens: 850 (issues 830, sessions with no card 20)");
    expect(lines).toContain("Usage-limit holds: 2");
    expect(lines).toContain("Minutes held: 40.0");
    expect(p.text.trimEnd().split("\n").at(-1)).toBe("RESULT: PASS");
  });

  test("a hold that no release or reset ends lasts to the end of the window", () => {
    const p = proofOf({
      extra: (s, at) => {
        at(FROM + 12 * H);
        s.appendEvent("provider.held", {
          tool: "claude",
          until: null,
          probe_at: FROM + 13 * H,
          source: "session",
          text: "limit",
        });
      },
    });
    expect(p.text).toContain("Usage-limit holds: 3");
    expect(p.text).toContain(`Minutes held: ${(40 + 8 * 60).toFixed(1)}`);
  });

  test("a second signal while a hold is on is the same hold", () => {
    const clock = new SetClock();
    const opened = Store.open(join(tempDir("proof-"), "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    const s = opened.value;
    const held = (at: number, until: number | null) => {
      clock.t = at;
      s.appendEvent("provider.held", {
        tool: "claude",
        until,
        probe_at: until === null ? at + 5 * 60_000 : null,
        source: "session",
        text: "limit",
      });
    };
    // Unknown reset, a moved probe, then the release: one hold of 20 minutes.
    held(FROM, null);
    held(FROM + 5 * 60_000, null);
    clock.t = FROM + 20 * 60_000;
    s.appendEvent("provider.released", { tool: "claude", reason: "probe-ok" });
    // A known reset, then the same reset again: one hold of 30 minutes.
    held(FROM + H, FROM + H + 30 * 60_000);
    held(FROM + H + 10 * 60_000, FROM + H + 30 * 60_000);
    const p = buildProof(s, { milestone: MILESTONE, from: FROM, to: TO, count: 0 });
    s.close();
    expect(p.text).toContain("Usage-limit holds: 2");
    expect(p.text).toContain("Minutes held: 50.0");
  });
});

describe("a failing window names its own rule", () => {
  for (const { rule, ...c } of CASES.flatMap((x) =>
    x.rule === null ? [] : [{ ...x, rule: x.rule }],
  )) {
    test(`${c.name}`, () => {
      const p = proofOf(c.tweak, {
        ...(c.count === undefined ? {} : { count: c.count }),
        ...(c.to === undefined ? {} : { to: c.to }),
      });
      expect(p.pass).toBe(false);
      expect(p.failed).toEqual([rule]);
      expect(p.text).toContain(`rule ${rule}: FAIL`);
      expect(p.text).toContain(`Failing rules: ${rule}`);
      expect(p.text.trimEnd().split("\n").at(-1)).toBe("RESULT: FAIL");
    });
  }

  test("every rule has a case", () => {
    expect(RULES.filter((r) => !CASES.some((c) => c.rule === r))).toEqual([]);
  });

  test("a fact that is missing fails its rule", () => {
    const merged = proofOf({ pr2: null });
    expect(merged.failed).toEqual(["merged-pr"]);
    const unmerged = proofOf({ merge2: TO + H });
    expect(unmerged.failed).toEqual(["inside-window"]);
  });

  test("an issue with no merge and no checks read fails both rules", () => {
    expect(proofOf({ noMerge2: true }).failed).toEqual(["merged-pr", "checks-merge"]);
  });

  test("two issues with one pull request number fail the rule", () => {
    const p = proofOf({ pr2: 11 });
    expect(p.failed).toEqual(["merged-pr"]);
  });

  test("an event of a review outside the window fails the rule", () => {
    const p = proofOf({
      extra: (s, at) => {
        at(TO + H);
        s.appendEvent("verify.attempt", { card: "AGX-1", outcome: "passed", tree: "t2" });
      },
    });
    expect(p.failed).toEqual(["inside-window"]);
  });
});

describe("human action", () => {
  const resume = (by: string | undefined) => ({
    extra: (s: Store, at: (t: number) => void) => {
      at(FROM + 9 * H);
      s.appendEvent("session.resume", {
        session: "s-1",
        ...(by === undefined ? {} : { by }),
      });
    },
  });

  test("a resume by the tick or by a session of the store is not a manual start", () => {
    expect(proofOf(resume("tick")).failed).toEqual([]);
    expect(proofOf(resume("s-2")).failed).toEqual([]);
    expect(proofOf(resume("eng:AGX-2")).failed).toEqual([]);
  });

  test("a resume by the owner is a manual start", () => {
    expect(proofOf(resume("owner")).failed).toEqual(["manual-start"]);
  });

  test("a resume by a writer that is not code of devd is a manual start", () => {
    expect(proofOf(resume("a-person")).failed).toEqual(["manual-start"]);
  });

  test("a start by the owner is a manual start", () => {
    const p = proofOf({
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.appendEvent("session.start", {
          session: "s-9",
          role: "engineer",
          card: "AGX-1",
          machine: "m",
          verifier: true,
          by: "owner",
        });
      },
    });
    expect(p.failed).toEqual(["manual-start"]);
  });

  const stop = (by: Record<string, string>) => ({
    extra: (s: Store, at: (t: number) => void) => {
      at(FROM + 9 * H);
      s.appendEvent("session.stop-asked", { session: "s-1", reason: "done", ...by });
    },
  });

  test("a stop asked by the owner or the cli is a manual state change; one of a session is not", () => {
    expect(proofOf(stop({ actor: "owner", stop_reason: "x" })).failed).toEqual(["manual-state"]);
    expect(proofOf(stop({ actor: "cli", stop_reason: "x" })).failed).toEqual(["manual-state"]);
    expect(proofOf(stop({ actor: "s-2", stop_reason: "x" })).failed).toEqual([]);
    expect(proofOf(stop({ by: "tick" })).failed).toEqual([]);
  });

  const moved = (card: string, actor: string) => ({
    extra: (s: Store, at: (t: number) => void) => {
      at(FROM + 9 * H);
      s.appendEvent("card.moved", { card, state: "done", from: "in-review", cause: "x", actor });
    },
  });

  test("a move of an issue by the cli or by observing is a manual state change", () => {
    expect(proofOf(moved("AGX-1", "cli")).failed).toEqual(["manual-state"]);
    expect(proofOf(moved("AGX-1", "observed")).failed).toEqual(["manual-state"]);
    expect(proofOf(moved("AGX-1", "tick")).failed).toEqual([]);
    expect(proofOf(moved("OTH-5", "cli")).failed).toEqual([]);
  });

  test("an override by the owner or the cli fails; one by a session does not", () => {
    const over = (actor: string) => ({
      extra: (s: Store, at: (t: number) => void) => {
        at(FROM + 9 * H);
        s.appendEvent("card.override", { card: "AGX-1", action: "done", actor, reason: "x" });
      },
    });
    expect(proofOf(over("owner")).failed).toEqual(["manual-state"]);
    expect(proofOf(over("cli")).failed).toEqual(["manual-state"]);
    expect(proofOf(over("s-2")).failed).toEqual([]);
  });

  test("an unblock that names the owner is not read", () => {
    const p = proofOf({
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.appendEvent("card.unblocked", { card: "AGX-1", by: "owner" });
      },
    });
    expect(p.failed).toEqual([]);
  });

  test("an owner answer: a message, a reply, a need answer or a prompt of a person", () => {
    const answers: Tweak[] = [
      {
        extra: (s, at) => {
          at(FROM + 9 * H);
          s.addMessage({
            kind: "owner-line",
            type: "message",
            from: "owner",
            to: "tl:P",
            text: "go",
          });
        },
      },
      {
        extra: (s, at) => {
          at(FROM + 9 * H);
          s.appendEvent("owner.reply", { update: "u", ask: 1 });
        },
      },
      {
        extra: (s, at) => {
          at(FROM + 9 * H);
          s.appendEvent("session.owner-prompt", { session: "s-1", source: "person" });
        },
      },
      {
        extra: (s, at) => {
          at(FROM + 9 * H);
          s.appendEvent("owner_prompt", { session: "s-1", source: "person", prompt_length: 3 });
        },
      },
    ];
    for (const a of answers) expect(proofOf(a).failed).toEqual(["owner-answer"]);
  });

  test("a prompt that devd typed, or one outside the window, is no owner answer", () => {
    const quiet: Tweak = {
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.appendEvent("session.owner-prompt", { session: "s-1" });
        at(TO + H);
        s.appendEvent("owner.reply", { update: "u", ask: 1 });
      },
    };
    expect(proofOf(quiet).failed).toEqual([]);
  });
});

describe("Claude only", () => {
  test("a null tool is not a tool that is not Claude", () => {
    const p = proofOf({
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.appendEvent("review.call", { card: "AGX-1", round: 2, outcome: "PASS" });
      },
    });
    expect(p.failed).toEqual([]);
  });

  test("a provider other than claude and anthropic fails; anthropic does not", () => {
    const run = (provider: string) =>
      proofOf({
        extra: (s, at) => {
          at(FROM + 9 * H);
          s.insertSession({
            session_id: "s-p",
            name: "em-p",
            role: "em",
            card_id: null,
            project: null,
            machine: "m",
            runtime: "claude",
            handle: "p",
            cwd: "/w",
            status: "running",
            started_at: FROM,
            launch_provider: provider,
          });
          s.recordSegmentMessages("s-p", [
            {
              id: "p-1",
              model: "m",
              at: FROM + 9 * H,
              tool: "claude",
              usage: {
                input_tokens: 1,
                cache_read_tokens: 0,
                cache_creation_tokens: 0,
                output_tokens: 0,
              },
            },
          ]);
        },
      }).failed;
    expect(run("vertex")).toEqual(["claude-sessions"]);
    expect(run("anthropic")).toEqual([]);
    expect(run("claude")).toEqual([]);
  });

  test("a spec review of an issue by codex fails", () => {
    const p = proofOf({
      extra: (s) => {
        s.addSpecReview({
          card_id: "AGX-1",
          round: 2,
          verdict: "PASS",
          reply: "ok",
          draft_sha256: "e",
          draft: null,
          call: {
            tool: "codex",
            model: "m",
            model_version: null,
            input_tokens: 1,
            output_tokens: 1,
          },
        });
      },
    });
    expect(p.failed).toEqual(["claude-reviews"]);
  });
});

describe("the tokens of an arbiter call", () => {
  const USAGE = {
    input_tokens: 11,
    cache_read_tokens: 22,
    cache_creation_tokens: 33,
    output_tokens: 44,
  };
  test("its tokens count in the report of the issue", () => {
    const p = proofOf({
      extra: (s, at) => {
        at(FROM + 9 * H);
        s.appendEvent("review.arbiter", { card: "AGX-1", tool: "claude", ...USAGE });
      },
    });
    expect(p.text).toContain(`AGX-1  Done  tokens ${415 + 11 + 22 + 33 + 44}`);
  });
});

import "./launch-proof-facts.test.ts";
