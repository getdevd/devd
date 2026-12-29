/** `devd spawn retro`: the model of the session, with or without `claude_model`, on a fake runner. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { launchModel, loadConfig } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSessionRunner, inProcessDevd } from "../../helpers/fake-runner.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { tempDir } from "../../helpers/tmp.ts";

setDefaultTimeout(120_000);

/** Runs `devd spawn retro --period 2026-W50` as the owner on a config with no `claude_model`. */
async function spawnRetro(models: Record<string, unknown>) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  const configPath = join(home, ".devd", "config.json");
  writeFileSync(configPath, JSON.stringify({ projects: {}, connections: {}, models }));
  const clock = new FakeClock(1_000_000);
  const base = {
    clock,
    cwd: home,
    which: whichAll,
    probe: fakeProbe(),
    version: TEST_VERSION,
    tracker: () => {
      throw new Error("never");
    },
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
  };
  const runner = new FakeSessionRunner(
    inProcessDevd({
      ...base,
      runner: () => {
        throw new Error("never");
      },
    }),
  );
  let err = "";
  const deps: CliDeps = {
    ...base,
    env: { PATH: "/usr/bin:/bin", HOME: home },
    runner: runner.factory(),
    readStdin: async () => "",
    out: () => {},
    err: (t) => {
      err += t;
    },
  };
  const code = await main(["spawn", "retro", "--period", "2026-W50"], deps);
  await runner.drain();
  const config = loadConfig(configPath);
  if (!config.ok) throw new Error("config");
  const spec = runner.specs.find((x) => x.target.role === "retro");
  return { code, err, spec, config: config.value };
}

describe("devd spawn retro", () => {
  test("uses models.retro, and needs no claude_model", async () => {
    const r = await spawnRetro({ retro: "claude-opus-5-5", step_up: ["claude-haiku-5-5"] });
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.spec?.target).toEqual({ role: "retro", period: "2026-W50", model: "claude-opus-5-5" });
    expect(launchModel(r.config, {}, "fallback")(r.spec?.target ?? { role: "retro" })).toBe(
      "claude-opus-5-5",
    );
  });

  test("uses the last name of models.step_up when models.retro is not set", async () => {
    const r = await spawnRetro({
      step_up: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
    });
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.spec?.target).toMatchObject({ role: "retro", model: "claude-opus-5-5" });
  });

  test("is refused with no model set, and names models.retro", async () => {
    const r = await spawnRetro({});
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("models.retro");
    expect(r.spec).toBeUndefined();
  });
});
