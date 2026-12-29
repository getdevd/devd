import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CliDeps, EXIT_USAGE } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { spawnChoice } from "../../../src/cli/spawn.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, modelSet } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { StartRequest } from "../../../src/remote/start-request.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const CONFIG = {
  projects: { p1: { repo: "/r" } },
  claude_model: "base-model",
  models: { engineer: { default: "eng-default", feature: { large: "eng-big" } }, tl: "tl-model" },
  sessions: { engineer: { extra_tools: ["Artifact", "WebSearch"] } },
};

const config = Config.parse(CONFIG);

/** `devd <argv>` with CONFIG; no session may start. */
async function devd(argv: readonly string[]) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(CONFIG));
  let err = "";
  const deps: CliDeps = {
    clock: new FakeClock(1_000_000),
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: fakeFactory({}).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("no session");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("no ship");
    },
    readStdin: async () => "",
  };
  return { code: await main(argv, deps), err };
}

describe("spawn choice", () => {
  test("repeated, comma and duplicate tools give one list", () => {
    for (const tool of [
      ["Artifact", "WebSearch"],
      ["Artifact,WebSearch"],
      ["Artifact,Artifact", "WebSearch"],
    ]) {
      const choice = spawnChoice({ tool }, config);
      expect(choice.ok && choice.value.extraTools).toEqual(["Artifact", "WebSearch"]);
    }
  });

  test("no flags choose nothing", () => {
    const choice = spawnChoice({}, config);
    expect(choice.ok && choice.value).toEqual({});
  });

  test("a tool outside the allowlist is refused with the allowed names", () => {
    const choice = spawnChoice({ tool: ["Workflow"] }, config);
    expect(choice.ok).toBe(false);
    if (!choice.ok) expect(choice.error).toContain("(allowed: Artifact, WebSearch)");
  });

  test("a model outside the model set is refused with the allowed names", () => {
    const choice = spawnChoice({ model: "other" }, config);
    expect(choice.ok).toBe(false);
    if (!choice.ok)
      expect(choice.error).toContain("(allowed: eng-default, eng-big, tl-model, base-model)");
    for (const model of ["eng-default", "eng-big", "tl-model", "base-model"]) {
      const ok = spawnChoice({ model }, config);
      expect(ok.ok && ok.value.model).toBe(model);
    }
  });

  test("the CLI refuses a tool or model outside the config", async () => {
    const tool = await devd(["spawn", "engineer", "--card", "MOX-9", "--tool", "Workflow"]);
    expect(tool.code).toBe(EXIT_USAGE);
    expect(tool.err).toContain("--tool Workflow is not in sessions.engineer.extra_tools");
    expect(tool.err).toContain("Artifact, WebSearch");
    const model = await devd(["spawn", "engineer", "--card", "MOX-9", "--model", "other"]);
    expect(model.code).toBe(EXIT_USAGE);
    expect(model.err).toContain("--model other is not a model in the config");
    expect(model.err).toContain("eng-default");
  });

  test("--tool and --model on a TL or the EM apply to an Engineer only", async () => {
    const cases: [string[], string][] = [
      [["spawn", "tl", "--project", "p1", "--tool", "Artifact"], "--tool"],
      [["spawn", "tl", "--project", "p1", "--model", "tl-model"], "--model"],
      [["spawn", "em", "--tool", "Artifact"], "--tool"],
      [["spawn", "em", "--model", "tl-model"], "--model"],
    ];
    for (const [argv, name] of cases) {
      const res = await devd(argv);
      expect(res.code).toBe(EXIT_USAGE);
      expect(res.err).toContain(`${name} applies to an Engineer only`);
    }
  });
});

describe("extra tools in the config and the start request", () => {
  const withTools = (extra_tools: unknown, role = "engineer") =>
    Config.safeParse({ sessions: { [role]: { extra_tools } } }).success;

  test("refuses rules, spaces, base tools and duplicates", () => {
    expect(withTools(["Artifact"])).toBe(true);
    for (const bad of [["Bash(git push:*)"], ["a b"], ["Bash"], ["Artifact", "Artifact"]])
      expect(withTools(bad)).toBe(false);
  });

  test("is an unknown key on the TL and the EM", () => {
    expect(withTools(["Artifact"], "tl")).toBe(false);
    expect(withTools(["Artifact"], "em")).toBe(false);
  });

  const request = {
    attempt: "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10",
    card: "MOX-9",
    project: "p1",
    repo_path: "/r",
    brief: "",
    card_text: { connection: "c", title: "t", description: "d" },
  };

  test("the start request takes extra tools and a model, and refuses others", () => {
    expect(
      StartRequest.safeParse({ ...request, extra_tools: ["Artifact"], model: "m" }).success,
    ).toBe(true);
    expect(StartRequest.safeParse({ ...request, extra_tool: ["Artifact"] }).success).toBe(false);
    expect(StartRequest.safeParse({ ...request, extra_tools: ["a b"] }).success).toBe(false);
    expect(StartRequest.safeParse({ ...request, extra_tools: ["Bash(x:*)"] }).success).toBe(false);
  });

  test("the model set has string and object entries and claude_model only", () => {
    expect(modelSet(config)).toEqual(["eng-default", "eng-big", "tl-model", "base-model"]);
    expect(modelSet(Config.parse({}))).toEqual([]);
  });
});
