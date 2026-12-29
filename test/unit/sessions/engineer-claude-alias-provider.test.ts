/** An explicit Claude alias keeps its billing provider; raw names and the built-in provider keep their request. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { engineerStart, spawnChoice } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import type { SessionTarget } from "../../../src/sessions/runner.ts";
import { choiceFields } from "../../../src/sessions/spawn.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CARD = LinearId.parse("MOX-9");
const target: SessionTarget = { role: "engineer", card: CARD };

const config = (extra: object = {}) =>
  Config.parse({
    claude_model: "sonnet",
    model_registry: [
      { alias: "sonnet", provider: "anthropic", model: "claude-sonnet-5-5" },
      { alias: "sonnet-bedrock", provider: "bedrock", model: "claude-sonnet-5-5" },
      { alias: "sonnet-vertex", provider: "vertex", model: "claude-sonnet-5-5" },
      { alias: "opus-bedrock", provider: "bedrock", model: "claude-opus-5-5" },
    ],
    ...extra,
  });

function store(): { s: Store; clock: FakeClock } {
  const clock = new FakeClock(1_000);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return { s: opened.value, clock };
}

function launchOf(cfg: Config, model?: string) {
  const choice = spawnChoice(model === undefined ? {} : { model }, cfg);
  expect(choice.ok).toBe(true);
  if (!choice.ok) return undefined;
  const res = engineerStart(target, cfg, store().s, choice.value);
  expect(res.ok).toBe(true);
  return res.ok ? res.value.choice?.launch : undefined;
}

describe("the same model on two providers across tiers", () => {
  const tiered = () =>
    Config.parse({
      claude_model: "ob",
      model_registry: [
        { alias: "ob", provider: "bedrock", model: "claude-opus-5-5" },
        { alias: "mb", provider: "bedrock", model: "claude-next-b" },
        { alias: "xb", provider: "bedrock", model: "claude-next-c" },
        { alias: "ha", provider: "anthropic", model: "claude-haiku-5-5" },
        { alias: "sa", provider: "anthropic", model: "claude-sonnet-5-5" },
        { alias: "oa", provider: "anthropic", model: "claude-opus-5-5" },
      ],
      // One model is Bedrock's low tier and Anthropic's high tier; the ceiling is mid.
      tiers: {
        low: { bedrock: "ob", anthropic: "ha" },
        mid: { bedrock: "mb", anthropic: "sa" },
        high: { bedrock: "xb", anthropic: "oa" },
      },
      max_tier: "mid",
    });

  test("the Anthropic alias is refused above the ceiling instead of routing to Bedrock low", () => {
    const cfg = tiered();
    const choice = spawnChoice({ model: "oa" }, cfg);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const res = engineerStart(target, cfg, store().s, choice.value);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain("max_tier");
  });

  test("a raw spelling that sits in two tiers under two providers is refused before any start", () => {
    const cfg = tiered();
    const choice = spawnChoice({ model: "claude-opus-5-5" }, cfg);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const res = engineerStart(target, cfg, store().s, choice.value);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain("registry alias");
  });

  test("a raw spelling with one tier keeps the legacy request: no launch", () => {
    const cfg = tiered();
    const choice = spawnChoice({ model: "claude-haiku-5-5" }, cfg);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const res = engineerStart(target, cfg, store().s, choice.value);
    expect(res.ok && res.value.choice?.launch).toBeUndefined();
    expect(res.ok && res.value.tier?.tier).toBe("low");
  });

  test("a retry of a run that started on the raw spelling is refused, not routed to a provider", () => {
    const { s, clock } = store();
    s.insertSession({
      session_id: "raw1",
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
      launch_model: "claude-opus-5-5",
    });
    s.recordSessionExit("raw1", "stop");
    const res = engineerStart(target, tiered(), s, undefined);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain("registry alias");
  });

  test("the permitted duplicate selects its exact provider", () => {
    const cfg = tiered();
    const choice = spawnChoice({ model: "ob" }, cfg);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const res = engineerStart(target, cfg, store().s, choice.value);
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "claude", provider: "bedrock" });
    expect(res.ok && res.value.tier?.tier).toBe("low");
  });
});

describe("a raw model repeated across tiers under one provider", () => {
  // Legacy valid: two aliases of one provider and model, in the low and mid tiers.
  const same = () =>
    Config.parse({
      claude_model: "sa",
      model_registry: [
        { alias: "sa", provider: "anthropic", model: "claude-sonnet-5-5" },
        { alias: "sb", provider: "anthropic", model: "claude-sonnet-5-5" },
        { alias: "oa", provider: "anthropic", model: "claude-opus-5-5" },
      ],
      tiers: { low: { anthropic: "sa" }, mid: { anthropic: "sb" }, high: { anthropic: "oa" } },
      max_tier: "high",
    });

  test("an owner's raw name selects the first tier and sends no launch", () => {
    const cfg = same();
    const choice = spawnChoice({ model: "claude-sonnet-5-5" }, cfg);
    expect(choice.ok).toBe(true);
    if (!choice.ok) return;
    const res = engineerStart(target, cfg, store().s, choice.value);
    expect(res.ok && res.value.tier?.tier).toBe("low");
    expect(res.ok && res.value.choice?.launch).toBeUndefined();
  });

  test("a retry of a run with no provider steps from the first tier to the next", () => {
    const { s, clock } = store();
    s.insertSession({
      session_id: "raw2",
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
      launch_model: "claude-sonnet-5-5",
    });
    s.recordSessionExit("raw2", "stop");
    const res = engineerStart(target, same(), s, undefined);
    expect(res.ok && res.value.tier?.tier).toBe("mid");
  });
});

describe("a Claude alias on another billing provider", () => {
  test("two aliases of one model on different providers give distinct launches", () => {
    const cfg = config();
    expect(launchOf(cfg, "sonnet-bedrock")).toEqual({ runner: "claude", provider: "bedrock" });
    expect(launchOf(cfg, "sonnet-vertex")).toEqual({ runner: "claude", provider: "vertex" });
  });

  test("the provider is stored on the session and survives the start request", () => {
    const launch = launchOf(config(), "sonnet-bedrock");
    expect(launch).toBeDefined();
    if (launch === undefined) return;
    expect(choiceFields({ ...target, launch })).toMatchObject({
      launch_runner: "claude",
      launch_provider: "bedrock",
    });
    const request = {
      attempt: "11111111-1111-4111-8111-111111111111",
      card: "MOX-9",
      project: "p",
      repo_path: "/r",
      launch,
      brief: "",
      card_text: { connection: "c", title: "t", description: "d" },
    };
    expect(StartRequest.parse(request).launch).toEqual(launch);
  });

  test("a retry keeps the provider of the failed run", () => {
    const cfg = config({ models: { step_up: ["sonnet-bedrock", "opus-bedrock"] } });
    const { s, clock } = store();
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
      started_at: clock.now(),
      launch_model: "claude-sonnet-5-5",
      launch_runner: "claude",
      launch_provider: "bedrock",
    });
    s.recordSessionExit("r1", "stop");
    const res = engineerStart(target, cfg, s, undefined);
    expect(res.ok && res.value.model).toBe("claude-opus-5-5");
    expect(res.ok && res.value.choice?.launch).toEqual({ runner: "claude", provider: "bedrock" });
  });
});

describe("choices that keep their shape", () => {
  test("no choice and a raw name carry no launch; an explicit built-in alias keeps its identity", () => {
    expect(launchOf(config())).toBeUndefined();
    expect(launchOf(config(), "sonnet")).toEqual({ runner: "claude", provider: "anthropic" });
    expect(
      launchOf(Config.parse({ claude_model: "claude-sonnet-5-5" }), "claude-sonnet-5-5"),
    ).toBeUndefined();
  });
});
