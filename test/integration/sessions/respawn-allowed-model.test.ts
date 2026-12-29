/** The resume entry point launches the default model when the stored one is not allowed. */
import { describe, expect, test } from "bun:test";
import { claudeArgv, ID, world } from "../../helpers/launch-model.ts";

const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const MODELS = { step_up: [HAIKU, SONNET], engineer: { default: SONNET } };

function modelOf(launches: Parameters<typeof claudeArgv>[0]): string | undefined {
  const argv = claudeArgv(launches);
  return argv[argv.indexOf("--model") + 1];
}

describe("a stored Opus session under a config of Haiku and Sonnet", () => {
  test("a resume launches the default model", async () => {
    const w = await world(MODELS);
    w.withStore((s) =>
      s.insertSession({
        session_id: ID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "P",
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: w.home,
        status: "gone",
        started_at: 1_000,
        launch_model: OPUS,
      }),
    );
    const res = await w.cli(["resume", ID]);
    expect(res.err).toBe("");
    expect(res.code).toBe(0);
    expect(modelOf(w.launches)).toBe(SONNET);
  });
});
