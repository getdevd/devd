import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ASK_KINDS, askKindProblems } from "../../../src/core/ask-kinds.ts";
import { askState } from "../../../src/core/ask-state.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EM = "55555555-5555-4555-8555-555555555555";
const EM2 = "66666666-6666-4666-8666-666666666666";
const HOUR = 3_600_000;
const START = 1_000_000;

function rig() {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), "{}");
  const clock = new FakeClock(START);
  const opened = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const seats: [string, string][] = [
    [EM, "em"],
    [EM2, "em2"],
  ];
  for (const [id, name] of seats)
    opened.value.insertSession({
      session_id: id,
      name,
      role: "em",
      card_id: null,
      project: null,
      machine: "hq",
      runtime: "fake",
      handle: id,
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
  return { open: () => opened.value, clock };
}

describe("askState", () => {
  test("reads open, answered, applied and expired, and open for a legacy ask", async () => {
    const r = rig();
    const s = r.open();
    const mk = (text: string, withDefault: boolean) =>
      s.addMessage({
        kind: "session-ask",
        type: "ask",
        from: EM,
        to: "owner",
        text,
        class: "owner-decision",
        ask_kind: "owner-decision",
        ...(withDefault ? { owner_default: { text: "d", timeout_ms: HOUR } } : {}),
      });
    const open = mk("open", false);
    const answered = mk("answered", false);
    s.addMessage({
      kind: "session-answer",
      type: "message",
      from: "owner",
      to: EM,
      text: "yes",
      reply_to: answered,
    });
    const applied = mk("applied", true);
    const expired = mk("expired", false);
    s.expireAsk(expired);
    r.clock.advance(HOUR);
    expect(s.resolveOwnerAsksByDefault()).toEqual([applied]);
    const legacy = s.addMessage({
      kind: "session-ask",
      type: "ask",
      from: EM,
      to: "em2",
      text: "old",
    });
    expect(s.expireAsk(legacy)).toBe(false);
    expect(askState(s, open)).toBe("open");
    expect(askState(s, answered)).toBe("answered");
    expect(askState(s, applied)).toBe("applied");
    expect(askState(s, expired)).toBe("expired");
    expect(askState(s, legacy)).toBe("open");
    s.close();
  });
});

describe("the ask kind registry", () => {
  test("every kind has one non-empty owner and one valid terminal default", () => {
    expect(Object.keys(ASK_KINDS)).toContain("owner-decision");
    expect(askKindProblems(ASK_KINDS)).toEqual([]);
  });

  test("a fixture kind with two owners, none or a bad default is a problem", () => {
    const bad = {
      two: { owner: ["a", "b"], terminal_default: "apply-default" },
      none: { terminal_default: "apply-default" },
      empty: { owner: "", terminal_default: "apply-default" },
      worse: { owner: "x", terminal_default: "shrug" },
      double: { owner: "x", terminal_default: ["apply-default", "chief-of-staff"] },
    };
    expect(askKindProblems(bad).length).toBe(5);
  });
});
