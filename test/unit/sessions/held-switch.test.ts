/** A new Engineer starts on the other provider while its default provider is held and the config allows it. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { engineerStart, spawnChoice } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { appendHold } from "../../../src/core/provider-hold.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionTarget } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("MOX-5");
const target: SessionTarget = { role: "engineer", card: CARD };
const HOME = tempDir();

const registry = [
  { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
  { alias: "opus", provider: "anthropic", model: "claude-opus-5-5" },
  { alias: "cx-mid", provider: "openai", model: "gpt-6", runner: "codex" },
  { alias: "cx-high", provider: "openai", model: "gpt-6-max", runner: "codex" },
];
const tiers = {
  low: { anthropic: "sonnet", openai: "cx-mid" },
  mid: { anthropic: "sonnet", openai: "cx-mid" },
  high: { anthropic: "opus", openai: "cx-high" },
};
const cfg = (extra: object = {}) =>
  Config.parse({
    claude_model: "sonnet",
    model_registry: registry,
    tiers,
    max_tier: "high",
    engineer_runners: { codex: { home: HOME } },
    machines: { hq: { slots: 2, engineer_runners: ["codex"] } },
    ...extra,
  });
const codexDefault = { models: { engineer: { default: "cx-mid" } } };

function open() {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

const hold = (store: Store, tool: "claude" | "codex") =>
  appendHold(store, { tool, until: null, probe_at: null, source: "manual", text: "limit" });

function start(config: Config, store: Store, flags: Record<string, string> = {}) {
  const choice = spawnChoice(flags, config);
  if (!choice.ok) throw new Error(choice.error);
  const res = engineerStart(target, config, store, choice.value);
  return res.ok ? res.value : null;
}

describe("a held default provider", () => {
  test("Claude held: the Codex model of the same tier, also with a tier", () => {
    const s = open();
    hold(s, "claude");
    expect(start(cfg(), s)?.choice?.launch).toEqual({ runner: "codex", provider: "openai" });
    expect(start(cfg(), s)?.model).toBe("gpt-6");
    const high = start(cfg(), s, { tier: "high", "tier-reason": "x" });
    expect(high?.model).toBe("gpt-6-max");
  });

  test("Codex held: the Claude model of the same tier, also with a tier", () => {
    const s = open();
    hold(s, "codex");
    const config = cfg(codexDefault);
    expect(start(config, s)?.model).toBe("claude-sonnet-5-5");
    expect(start(config, s)?.choice?.launch?.runner).toBe("claude");
    const high = start(config, s, { tier: "high", "tier-reason": "x" });
    expect(high?.model).toBe("claude-opus-5-5");
  });

  test("no hold: the choice is unchanged", () => {
    const s = open();
    expect(start(cfg(), s)?.model).toBe("claude-sonnet-5-5");
    expect(start(cfg(codexDefault), s)?.model).toBe("gpt-6");
  });

  test("both held: the choice is unchanged", () => {
    const s = open();
    hold(s, "claude");
    hold(s, "codex");
    expect(start(cfg(), s)?.model).toBe("claude-sonnet-5-5");
    expect(start(cfg(codexDefault), s)?.model).toBe("gpt-6");
  });

  test("Codex not enabled or listed by no machine: stays on the held provider", () => {
    const s = open();
    hold(s, "claude");
    expect(start(cfg({ engineer_runners: undefined }), s)?.model).toBe("claude-sonnet-5-5");
    expect(start(cfg({ machines: undefined }), s)?.model).toBe("claude-sonnet-5-5");
    expect(start(cfg({ machines: { hq: { slots: 2 } } }), s)?.model).toBe("claude-sonnet-5-5");
  });

  test("tiers that name no model of the other runner, or no tiers: unchanged", () => {
    const s = open();
    hold(s, "claude");
    const claudeOnly = {
      low: { anthropic: "sonnet" },
      mid: { anthropic: "sonnet" },
      high: { anthropic: "opus" },
    };
    expect(start(cfg({ tiers: claudeOnly }), s)?.model).toBe("claude-sonnet-5-5");
    expect(start(cfg({ tiers: undefined }), s)?.model).toBe("claude-sonnet-5-5");
  });

  test("a card with an earlier Engineer row keeps its provider", () => {
    const s = open();
    hold(s, "claude");
    s.insertSession({
      session_id: "r1",
      name: `eng:${CARD}`,
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: 1_000,
      launch_model: "claude-sonnet-5-5",
    });
    s.recordSessionExit("r1", "done");
    const again = start(cfg(), s);
    expect(again?.model).toBe("claude-sonnet-5-5");
    expect(again?.choice?.launch?.runner).not.toBe("codex");
  });

  test("a named model never switches", () => {
    const s = open();
    hold(s, "claude");
    const named = start(cfg(), s, { model: "claude-sonnet-5-5" });
    expect(named?.model).toBe("claude-sonnet-5-5");
    expect(named?.choice?.launch?.runner).not.toBe("codex");
  });
});
