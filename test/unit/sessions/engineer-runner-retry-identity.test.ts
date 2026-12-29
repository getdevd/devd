/** A retry or a lead tier keeps the runner and provider of the alias it selected. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { engineerStart, spawnChoice } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionTarget } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOME = tempDir();
const CARD = LinearId.parse("MOX-8");
const target: SessionTarget = { role: "engineer", card: CARD };
const runners = { codex: { home: HOME } };

function openStore(): { store: Store; clock: FakeClock } {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, clock };
}

/** An earlier Codex run that was stopped. */
function failedCodexRun(store: Store, clock: FakeClock, model: string, provider: string) {
  store.insertSession({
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
    started_at: clock.now(),
    launch_model: model,
    launch_runner: "codex",
    launch_provider: provider,
  });
  clock.advance(10);
  store.recordSessionExit("r1", "stop");
  clock.advance(10);
}

describe("a billing provider that runs different runners in different tiers", () => {
  const config = () =>
    Config.parse({
      claude_model: "sonnet",
      engineer_runners: runners,
      model_registry: [
        { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
        { alias: "mix-low", provider: "mixed", model: "mix-a", runner: "codex" },
        { alias: "mix-mid", provider: "mixed", model: "mix-b" },
      ],
      models: { engineer: "mix-low" },
      tiers: { low: { mixed: "mix-low" }, mid: { mixed: "mix-mid" }, high: { mixed: "mix-mid" } },
      max_tier: "high",
    });

  test("a Codex retry is refused rather than moved to the Claude entry of the next tier", () => {
    const { store, clock } = openStore();
    failedCodexRun(store, clock, "mix-a", "mixed");
    const res = engineerStart(target, config(), store, undefined);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain("stays on its runner");
    expect(!res.ok && res.error).toContain("tiers.mid.mixed");
  });
});

describe("an untiered retry on one runner across providers", () => {
  test("the step up carries the provider of the alias it picked", () => {
    const config = Config.parse({
      claude_model: "sonnet",
      engineer_runners: runners,
      model_registry: [
        { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
        { alias: "cx-a", provider: "openai", model: "gpt-a", runner: "codex" },
        { alias: "cx-b", provider: "azure", model: "gpt-b", runner: "codex" },
      ],
      models: { engineer: "cx-a", step_up: ["cx-a", "cx-b"] },
    });
    const { store, clock } = openStore();
    failedCodexRun(store, clock, "gpt-a", "openai");
    const res = engineerStart(target, config, store, undefined);
    expect(res.ok && res.value.model).toBe("gpt-b");
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "codex", provider: "azure" });
  });
});

describe("a lead's tier when the card default and the global Engineer default differ", () => {
  const config = () =>
    Config.parse({
      claude_model: "sonnet",
      engineer_runners: runners,
      model_registry: [
        { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
        { alias: "cx-low", provider: "openai", model: "gpt-low", runner: "codex" },
        { alias: "cx-mid", provider: "openai", model: "gpt-mid", runner: "codex" },
        { alias: "cx-high", provider: "openai", model: "gpt-high", runner: "codex" },
      ],
      models: {
        engineer: {
          default: "sonnet",
          doc: "cx-low",
          config: "cx-low",
          bug: "cx-low",
          feature: "cx-low",
        },
      },
      tiers: { low: { openai: "cx-low" }, mid: { openai: "cx-mid" }, high: { openai: "cx-high" } },
      max_tier: "mid",
    });

  test("the tier is validated and resolved for the card default's provider", () => {
    const cfg = config();
    const choice = spawnChoice({ tier: "mid", "tier-reason": "wide change" }, cfg);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const { store } = openStore();
    const res = engineerStart(target, cfg, store, choice.value);
    expect(res.ok && res.value.model).toBe("gpt-mid");
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "codex", provider: "openai" });
  });

  test("a tier above max_tier is still refused at the flag, naming it", () => {
    const choice = spawnChoice({ tier: "high", "tier-reason": "x" }, config());
    expect(choice.ok).toBe(false);
    expect(!choice.ok && choice.error).toContain("max_tier");
  });
});
