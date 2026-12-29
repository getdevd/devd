import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { engineerStart } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import {
  type Config,
  describeConfigError,
  launchModel,
  loadConfig,
} from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import type { SessionTarget } from "../../../src/sessions/runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const target: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };

function store(): Store {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1));
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

/** The model a verifier start gets under the config, and the model the launch then runs. */
function started(config: Config): { start: string | null; launch: string } {
  const s = store();
  const res = engineerStart(target, config, s, { verifier: true });
  if (!res.ok) throw new Error(res.error);
  const model = res.value.choice?.model;
  return {
    start: res.value.model,
    launch: launchModel(config, s, "claude-opus-5-5")({ ...target, ...(model ? { model } : {}) }),
  };
}

describe("the verifier model", () => {
  test("a registered verifier model selects the interactive worker runner", () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(
      path,
      JSON.stringify({
        verifier_model: "trial",
        model_registry: [
          { alias: "trial", model: "gpt-6.2-astra", provider: "openai", runner: "codex" },
        ],
      }),
    );
    const cfg = loadConfig(path);
    expect(cfg.ok ? "ok" : describeConfigError(cfg.error)).toBe("ok");
    if (!cfg.ok) return;
    const s = store();
    try {
      const choice = engineerStart(target, cfg.value, s, { verifier: true });
      expect(choice).toMatchObject({
        ok: true,
        value: {
          choice: {
            verifier: true,
            model: "gpt-6.2-astra",
            launch: { provider: "openai", runner: "codex" },
          },
        },
      });
    } finally {
      s.close();
    }
  });

  test("claude-haiku-5-5 in the config runs the verifier on claude-haiku-5-5", () => {
    const run = started({ claude_model: "claude-opus-5-5", verifier_model: "claude-haiku-5-5" });
    expect(run).toEqual({ start: "claude-haiku-5-5", launch: "claude-haiku-5-5" });
  });

  test("with no setting the verifier runs on claude-sonnet-5-5, not the session model", async () => {
    // Loaded here and asserted, so a base without the setting fails by assertion.
    const mod = await import("../../../src/core/config.ts");
    expect("verifierModelOf" in mod).toBe(true);
    expect(mod.verifierModelOf?.({})).toBe("claude-sonnet-5-5");
    expect(started({ claude_model: "claude-opus-5-5" })).toEqual({
      start: "claude-sonnet-5-5",
      launch: "claude-sonnet-5-5",
    });
  });

  test("a registered alias matching the default cannot launch a forbidden model", () => {
    const path = join(tempDir(), "config.json");
    const alias = "claude-sonnet-5-5";
    writeFileSync(
      path,
      JSON.stringify({
        verifier_model: alias,
        model_registry: [{ alias, model: "claude-opus-5-5", runner: "codex", provider: "openai" }],
      }),
    );
    expect(loadConfig(path).ok).toBe(false);
  });

  test("claude-opus-5-5 is refused with a message", () => {
    const path = join(tempDir(), "config.json");
    writeFileSync(path, JSON.stringify({ verifier_model: "claude-opus-5-5" }));
    const loaded = loadConfig(path);
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    const text = describeConfigError(loaded.error);
    expect(text).toContain("verifier_model");
    expect(text).toContain("Opus is not allowed");
  });
});
