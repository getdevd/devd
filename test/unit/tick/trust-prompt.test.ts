/** A pane at the workspace trust prompt gets Enter once, and the tick does not triage it. */
import { beforeEach, describe, expect, test } from "bun:test";
import { err, ok, type Result } from "../../../src/core/result.ts";
import type { SessionError, SessionRef } from "../../../src/sessions/runner.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { ENG, ENG2, IDLE, sayAll, TL, triageWorld } from "../../helpers/triage-world.ts";

const PROMPT = "❯ 1. Yes, I trust this folder\n  2. No, exit\n  Enter to confirm\n";
const LINES = PROMPT.trimEnd().split("\n");
const REF: SessionRef = { sessionId: "s", name: "n", runtime: "fake", handle: "h" };

async function mod() {
  const m = await import("../../../src/tick/trust-prompt.ts").catch(() => null);
  expect(m?.trustPromptShown).toBeDefined();
  if (m === null) throw new Error("no module");
  return m;
}

function fakeRunner(mode: "ok" | "error" | "throw" = "ok") {
  const calls: unknown[] = [];
  class Keys extends StubRunner {
    override async sendKeys(
      _ref?: SessionRef,
      keys?: unknown,
    ): Promise<Result<void, SessionError>> {
      calls.push(keys);
      if (mode === "throw") throw new Error("boom");
      return mode === "ok" ? ok(undefined) : err({ kind: "keys-failed", detail: "x" });
    }
  }
  return { runner: new Keys(), calls };
}

beforeEach(async () => {
  const m = await import("../../../src/tick/trust-prompt.ts").catch(() => null);
  m?.resetTrustPromptMemory();
});

describe("trustPromptShown", () => {
  test("true for the prompt, false for an empty pane", async () => {
    const { trustPromptShown } = await mod();
    expect(trustPromptShown(PROMPT.trimEnd().split("\n"))).toBe(true);
    expect(trustPromptShown([])).toBe(false);
  });

  for (const mark of ["●", "⏺", ">", "  ●", "  ⏺", "  >"]) {
    test(`false when a later line starts with "${mark}"`, async () => {
      const { trustPromptShown } = await mod();
      expect(
        trustPromptShown(["❯ 1. Yes, I trust this folder", "  2. No, exit", `${mark} done`]),
      ).toBe(false);
    });
  }
});

describe("clearTrustPrompt", () => {
  test("sends Enter once per hash", async () => {
    const { clearTrustPrompt } = await mod();
    const { runner, calls } = fakeRunner();
    expect(await clearTrustPrompt(runner, REF, "a", "h1", LINES, [], async () => LINES)).toBe(
      "sent",
    );
    expect(await clearTrustPrompt(runner, REF, "a", "h1", LINES, [], async () => LINES)).toBe(
      "seen",
    );
    expect(calls).toEqual(["Enter"]);
    expect(await clearTrustPrompt(runner, REF, "a", "h2", LINES, [], async () => LINES)).toBe(
      "sent",
    );
    expect(calls).toHaveLength(2);
  });

  test("stops after 3 sends to one session", async () => {
    const { clearTrustPrompt } = await mod();
    const { runner, calls } = fakeRunner();
    for (const h of ["1", "2", "3"])
      expect(await clearTrustPrompt(runner, REF, "a", h, LINES, [], async () => LINES)).toBe(
        "sent",
      );
    expect(await clearTrustPrompt(runner, REF, "a", "4", LINES, [], async () => LINES)).toBe(
      "seen",
    );
    expect(calls).toHaveLength(3);
  });

  test("memory holds one entry per session", async () => {
    const { clearTrustPrompt, resetTrustPromptMemory, trustPromptMemory } = await mod();
    const { runner } = fakeRunner();
    for (let i = 0; i < 100; i++)
      await clearTrustPrompt(runner, REF, `s${i}`, "h", LINES, [], async () => LINES);
    expect(trustPromptMemory.size).toBe(100);
    resetTrustPromptMemory();
    for (let i = 0; i < 100; i++)
      await clearTrustPrompt(runner, REF, "one", `h${i}`, LINES, [], async () => LINES);
    expect(trustPromptMemory.size).toBe(1);
  });

  const failureModes: ("error" | "throw")[] = ["error", "throw"];
  for (const mode of failureModes) {
    test(`a ${mode} is failed and not remembered`, async () => {
      const { clearTrustPrompt } = await mod();
      const { runner, calls } = fakeRunner(mode);
      expect(await clearTrustPrompt(runner, REF, "a", "h", LINES, [], async () => LINES)).toBe(
        "failed",
      );
      expect(await clearTrustPrompt(runner, REF, "a", "h", LINES, [], async () => LINES)).toBe(
        "failed",
      );
      expect(calls).toHaveLength(2);
    });
  }
});

describe("through the audit", () => {
  test("the prompt pane is cleared on its first pass, then triaged once idle", async () => {
    const w = triageWorld();
    w.session(ENG, "engineer", "A-1");
    w.session(ENG2, "engineer", "A-2");
    w.panes.set(ENG, PROMPT);
    await w.pass();
    expect(w.keys).toEqual([`${ENG}|Enter`]);
    expect(w.prompts).toHaveLength(0);
    expect(w.sent).toEqual([]);
    const events = w.store.eventsOfKind("tick.trust-prompt-cleared");
    expect(events.map((e) => e.data.session)).toEqual([ENG]);

    w.clock.advance(IDLE);
    w.answers.push(
      sayAll({ id: ENG, state: "working", reason: "" }, { id: ENG2, state: "working", reason: "" }),
    );
    await w.pass();
    expect(w.keys).toEqual([`${ENG}|Enter`]);
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).toContain("Yes, I trust this folder");
    expect(w.prompts[0]).toContain(`BEGIN PANE ${ENG2}`);
  });

  test("a TL pane gets Enter too", async () => {
    const w = triageWorld();
    w.session(TL, "tl");
    w.panes.set(TL, PROMPT);
    await w.pass();
    expect(w.keys).toEqual([`${TL}|Enter`]);
    expect(w.prompts).toHaveLength(0);
  });
});
