/** The runner, model and provider of an Engineer launch: owner alias, lead tier, card default, step up. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { engineerStart, spawnChoice } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { leadReviewers } from "../../../src/core/lead-policy.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionTarget } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOME = tempDir();
const CARD = LinearId.parse("MOX-7");
const target: SessionTarget = { role: "engineer", card: CARD };

const registry = [
  { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
  { alias: "opus", provider: "anthropic", model: "claude-opus-5-5" },
  { alias: "cx-small", provider: "openai", model: "gpt-6-mini", runner: "codex" },
  { alias: "cx-big", provider: "openai", model: "gpt-6", runner: "codex" },
  { alias: "cx-max", provider: "openai", model: "gpt-6-max", runner: "codex" },
];

const base = {
  claude_model: "sonnet",
  model_registry: registry,
  engineer_runners: { codex: { home: HOME } },
};
const cfg = (extra: object = {}) => Config.parse({ ...base, ...extra });

function openStore(): { store: Store; clock: FakeClock } {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { store: opened.value, clock };
}

let n = 0;
/** An earlier run that was stopped, on the runner and model given. */
function failedRun(
  store: Store,
  clock: FakeClock,
  model: string,
  launch?: { runner: "codex"; provider: string },
) {
  n += 1;
  store.insertSession({
    session_id: `r${n}`,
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
    ...(launch === undefined
      ? {}
      : { launch_runner: launch.runner, launch_provider: launch.provider }),
  });
  clock.advance(10);
  store.recordSessionExit(`r${n}`, "stop");
  clock.advance(10);
}

function started(config: Config, choice?: Parameters<typeof engineerStart>[3]) {
  const { store, clock } = openStore();
  const res = engineerStart(target, config, store, choice);
  return { res, store, clock };
}

describe("the runner of an Engineer launch", () => {
  test("no choice and no card default selects Claude with no launch", () => {
    const { res } = started(cfg());
    expect(res.ok && res.value.choice?.launch).toBeUndefined();
    expect(res.ok && res.value.model).toBe("claude-sonnet-5-5");
  });

  test("a raw Claude config keeps its model and runner", () => {
    const { res } = started(Config.parse({ claude_model: "claude-opus-5-5" }));
    expect(res.ok && res.value.model).toBe("claude-opus-5-5");
    expect(res.ok && res.value.choice?.launch).toBeUndefined();
  });

  test("an owner alias of a Codex model names the runner, the model and its provider", () => {
    const config = cfg();
    const choice = spawnChoice({ model: "cx-big" }, config);
    expect(choice.ok && choice.value).toMatchObject({
      model: "gpt-6",
      launch: { runner: "codex", provider: "openai" },
    });
    if (!choice.ok) return;
    const { res } = started(config, choice.value);
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "codex", provider: "openai" });
    expect(res.ok && res.value.model).toBe("gpt-6");
  });

  test("a card-type default that is a Codex alias gives the same launch every time", () => {
    const config = cfg({ models: { engineer: { default: "sonnet", feature: "cx-big" } } });
    const a = started(config).res;
    const b = started(config).res;
    expect(a.ok && a.value.choice?.launch).toEqual({ runner: "codex", provider: "openai" });
    expect(a.ok && a.value.model).toBe("gpt-6");
    expect(a).toEqual(b);
  });

  test("an unknown alias is refused and names model_registry", () => {
    const choice = spawnChoice({ model: "nope" }, cfg());
    expect(choice.ok).toBe(false);
    expect(!choice.ok && choice.error).toContain("--model nope");
    expect(!choice.ok && choice.error).toContain("model_registry");
  });

  test("Codex is opt-in: a Codex alias with no engineer_runners.codex is refused", () => {
    const config = cfg({ engineer_runners: undefined });
    const choice = spawnChoice({ model: "cx-big" }, config);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const { res } = started(config, choice.value);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain("gpt-6");
    expect(!res.ok && res.error).toContain("engineer_runners.codex");
  });
});

describe("other roles", () => {
  test("a TL start has no model and no launch, whatever the registry holds", () => {
    const { store } = openStore();
    const res = engineerStart({ role: "tl", project: "p" }, cfg(), store, undefined);
    expect(res.ok && res.value).toEqual({ choice: undefined, escalation: null, model: null });
  });

  test("a verifier keeps the launch of verifier_model, not the Engineer's card default", () => {
    const config = cfg({
      verifier_model: "cx-small",
      models: { engineer: { default: "sonnet", feature: "cx-big" } },
    });
    const { store } = openStore();
    const res = engineerStart(target, config, store, { verifier: true });
    expect(res.ok && res.value.choice).toMatchObject({
      model: "gpt-6-mini",
      launch: { runner: "codex", provider: "openai" },
    });
  });
});

describe("a lead's tier", () => {
  const tiered = (extra: object = {}) =>
    cfg({
      models: { engineer: { default: "cx-small" } },
      tiers: {
        low: { openai: "cx-small" },
        mid: { openai: "cx-big" },
        high: { openai: "cx-max" },
      },
      max_tier: "mid",
      ...extra,
    });

  test("a permitted tier gives the model and runner the registry maps to it", () => {
    const config = tiered();
    const choice = spawnChoice({ tier: "mid", "tier-reason": "wide change" }, config);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const { res } = started(config, choice.value);
    expect(res.ok && res.value.model).toBe("gpt-6");
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "codex", provider: "openai" });
  });

  test("a tier above max_tier is refused and names it", () => {
    const choice = spawnChoice({ tier: "high", "tier-reason": "x" }, tiered());
    expect(choice.ok).toBe(false);
    expect(!choice.ok && choice.error).toContain("max_tier");
  });
  test.each([
    ["cx-big", "gpt-6", null],
    ["cx-max", null, "max_tier"],
    ["opus", null, "unknown-tier"],
  ])("a lead policy respects the existing tier limit for %s", (alias, model, failure) => {
    const config = tiered({
      projects: {
        p: {
          repo: HOME,
          lead_policy: { engineer: alias, verifier: "sonnet", reviewers: { default: ["sonnet"] } },
        },
      },
    });
    const { store } = openStore();
    const result = engineerStart(target, config, store, undefined, false, "p");
    if (failure === null) expect(result.ok && result.value.model).toBe(model);
    else expect(!result.ok && result.error).toContain(failure);
    store.close();
  });
});

describe("two aliases that share one model name", () => {
  // The same model string is a Claude entry and a Codex entry; each tier names one of them.
  const shared = (extra: object = {}) =>
    Config.parse({
      ...base,
      model_registry: [
        ...registry,
        { alias: "gate-a", provider: "anthropic", model: "shared-model" },
        { alias: "gate-x", provider: "openai", model: "shared-model", runner: "codex" },
      ],
      models: { engineer: { default: "sonnet" } },
      tiers: {
        low: { anthropic: "sonnet", openai: "cx-small" },
        mid: { anthropic: "gate-a", openai: "gate-x" },
        high: { anthropic: "opus", openai: "cx-big" },
      },
      max_tier: "high",
      ...extra,
    });

  test("the Codex alias keeps its runner and provider through tier validation", () => {
    const config = shared();
    const choice = spawnChoice({ model: "gate-x" }, config);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const { res } = started(config, choice.value);
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "codex", provider: "openai" });
    expect(res.ok && res.value.tier?.tier).toBe("mid");
  });

  test("the Claude alias of the same name stays on Claude", () => {
    const config = shared();
    const choice = spawnChoice({ model: "gate-a" }, config);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const { res } = started(config, choice.value);
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "claude", provider: "anthropic" });
  });

  test("a step up from the Codex run goes to the Codex tier above, not a Claude one", () => {
    const { store, clock } = openStore();
    failedRun(store, clock, "shared-model", { runner: "codex", provider: "openai" });
    const res = engineerStart(target, shared(), store, undefined);
    expect(res.ok && res.value.model).toBe("gpt-6");
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "codex", provider: "openai" });
  });

  test("a Codex default restarted by an override carries its own launch", () => {
    const config = cfg({ models: { engineer: { default: "cx-small" }, step_up: ["cx-small"] } });
    const { store, clock } = openStore();
    for (let i = 0; i < 3; i++)
      failedRun(store, clock, "gpt-6-mini", { runner: "codex", provider: "openai" });
    const refused = engineerStart(target, config, store, undefined);
    expect(refused.ok).toBe(false);
    const restarted = engineerStart(target, config, store, undefined, true);
    expect(restarted.ok && restarted.value.model).toBe("gpt-6-mini");
    expect(restarted.ok && restarted.value.choice?.launch).toEqual({
      runner: "codex",
      provider: "openai",
    });
  });
});

describe("a step up after a failed run", () => {
  const steps = (extra: object = {}) =>
    cfg({
      models: { step_up: ["sonnet", "opus", "cx-small", "cx-big", "cx-max"] },
      ...extra,
    });

  test("a Codex run steps to the next Codex model and stays on Codex", () => {
    const { store, clock } = openStore();
    failedRun(store, clock, "gpt-6-mini", { runner: "codex", provider: "openai" });
    const res = engineerStart(target, steps(), store, undefined);
    expect(res.ok && res.value.model).toBe("gpt-6");
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "codex", provider: "openai" });
  });

  test("a Claude run steps to the next Claude model, not a Codex one", () => {
    const { store, clock } = openStore();
    failedRun(store, clock, "claude-sonnet-5-5");
    const res = engineerStart(target, steps(), store, undefined);
    expect(res.ok && res.value.model).toBe("claude-opus-5-5");
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "claude", provider: "anthropic" });
  });

  test("each runner refuses at its own limit and names the setting", () => {
    const parsed = Config.safeParse({
      ...steps(),
      engineer_runners: {
        codex: { home: HOME, max_escalations: 1 },
        claude: { max_escalations: 3 },
      },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const config = parsed.data;
    const codex = openStore();
    for (let i = 0; i < 2; i++)
      failedRun(codex.store, codex.clock, "gpt-6-mini", { runner: "codex", provider: "openai" });
    const refusedCodex = engineerStart(target, config, codex.store, undefined);
    expect(!refusedCodex.ok && refusedCodex.error).toContain(
      "engineer_runners.codex.max_escalations",
    );

    const claude = openStore();
    // The fallback limit here is 2, so three failed runs step up only when the configured 3 is read.
    for (let i = 0; i < 3; i++) failedRun(claude.store, claude.clock, "claude-sonnet-5-5");
    const stepped = engineerStart(target, config, claude.store, undefined);
    expect(stepped.ok && stepped.value.model).toBe("claude-opus-5-5");
    failedRun(claude.store, claude.clock, "claude-sonnet-5-5");
    const refusedClaude = engineerStart(target, config, claude.store, undefined);
    expect(!refusedClaude.ok && refusedClaude.error).toContain(
      "engineer_runners.claude.max_escalations",
    );
  });
});

test("the first spec review fixes the exact launch choices across config changes and restarts", () => {
  const db = join(tempDir(), "policy.db");
  const clock = new FakeClock(1_000);
  const open = () => {
    const opened = Store.open(db, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    return opened.value;
  };
  const lead = (alias: string) => ({
    repo: HOME,
    lead_policy: { engineer: alias, verifier: "cx-small", reviewers: { default: [alias] } },
  });
  const before = cfg({ projects: { p: lead("cx-big"), other: { repo: HOME } } });
  const after = cfg({ projects: { p: lead("sonnet"), other: { repo: HOME } } });
  const first = open();
  expect(leadReviewers(before, first, "p", CARD, "spec")).toEqual([
    { tool: "codex", model: "gpt-6" },
  ]);
  first.close();

  const restarted = open();
  try {
    const engineer = engineerStart(target, after, restarted, undefined, false, "p");
    expect(engineer.ok && engineer.value.choice).toMatchObject({
      model: "gpt-6",
      launch: { runner: "codex", provider: "openai" },
    });
    const verifier = engineerStart(target, after, restarted, { verifier: true }, false, "p");
    expect(verifier.ok && verifier.value.choice).toMatchObject({
      model: "gpt-6-mini",
      launch: { runner: "codex", provider: "openai" },
    });
    expect(leadReviewers(after, restarted, "other", CARD, "code")).toBeUndefined();
    expect(leadReviewers(after, restarted, "p", "MOX-8", "code")).toEqual([
      { tool: "claude", model: "claude-sonnet-5-5" },
    ]);
    const disabled = cfg({ projects: { p: { repo: HOME, lead_policy: null } } });
    expect(leadReviewers(disabled, restarted, "p", "MOX-9", "code")).toBeUndefined();
    expect(leadReviewers(disabled, restarted, "p", CARD, "code")).toEqual([
      { tool: "codex", model: "gpt-6" },
    ]);
  } finally {
    restarted.close();
  }
});
