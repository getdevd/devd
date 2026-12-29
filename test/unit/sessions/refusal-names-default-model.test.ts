/** A refused --model or --tier says that a plain spawn runs the default model. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { choiceRefusal } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { tempDir } from "../../helpers/tmp.ts";

const WAY_OUT = "spawn without the flag to run the default model";

describe("the way out in a refusal", () => {
  test("a non-owner --model refusal ends with it", () => {
    const clock = new FakeClock(1_000);
    const opened = Store.open(join(tempDir(), "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    store.insertSession({
      session_id: "s1",
      name: "eng:MOX-1",
      role: "engineer",
      card_id: "MOX-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/x",
      status: "running",
      started_at: clock.now(),
      launch_model: "claude-sonnet-5-5",
      secret_hash: hashSessionSecret("sec"),
    });
    const env = { DEVD_SESSION_ID: "s1", DEVD_SESSION_SECRET: "sec" };
    const refusal = choiceRefusal({ model: "claude-sonnet-5-5" }, env, store);
    expect(refusal).not.toBeNull();
    expect(refusal?.endsWith(WAY_OUT)).toBe(true);
  });

  test("tierModel with no tiers ends with it", async () => {
    const mod = await import("../../../src/core/tiers.ts").catch(() => null);
    const config = Config.parse({ claude_model: "claude-sonnet-5-5" });
    const result = mod?.tierModel(config, "mid");
    expect(result?.ok).toBe(false);
    if (result === undefined || result.ok) return;
    expect(result.error.endsWith(WAY_OUT)).toBe(true);
  });
});

describe("--tier without a reason on a config with no tiers", () => {
  test("names the missing tiers and the way out", async () => {
    const mod = await import("../../../src/cli/spawn.ts");
    const config = Config.parse({ claude_model: "claude-sonnet-5-5" });
    const result = mod.spawnChoice({ tier: "mid" }, config);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.endsWith(WAY_OUT)).toBe(true);
  });
});
