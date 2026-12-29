import { describe, expect, test } from "bun:test";
import { launchLimits, validateConfig } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { claudeArgs } from "../../../src/sessions/claude/launch.ts";
import type { SessionSpec, SessionTarget } from "../../../src/sessions/runner.ts";

const ID = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f10";

function spec(target: SessionTarget, over: Partial<SessionSpec> = {}): SessionSpec {
  return {
    target,
    cwd: "/repo",
    rolePromptFile: "/home/u/.devd/roles/em.md",
    firstMessage: "Start.",
    env: {},
    tools: { mcpServers: {}, allowedTools: [] },
    ...over,
  };
}

const pairs = (args: string[]): string[] =>
  args.flatMap((a, i) =>
    a === "--remote-control" || a === "--name" ? [`${a} ${args[i + 1]}`] : [],
  );

const chief = (name: string | undefined, resume: boolean, test = false): string[] => {
  const config = { sessions: {}, chief_of_staff: name === undefined ? {} : { display_name: name } };
  const limits = launchLimits(config, "em");
  return claudeArgs(
    spec({ role: "em" }, test ? { testSession: true } : {}),
    ID,
    "m",
    resume,
    limits,
    undefined,
  );
};

describe("the shown name of the chief of staff", () => {
  for (const name of ["Boss", "123"]) {
    for (const resume of [false, true]) {
      test(`${name}, ${resume ? "resume" : "start"}`, () => {
        expect(pairs(chief(name, resume))).toEqual([`--remote-control ${name}`, `--name ${name}`]);
      });
    }
  }

  test("a proof run keeps the test- prefix", () => {
    expect(pairs(chief("Boss", false, true))).toEqual([
      "--remote-control test-Boss",
      "--name test-Boss",
    ]);
  });

  test("without the key the name is Dave", () => {
    expect(pairs(chief(undefined, false))).toEqual(["--remote-control Dave", "--name Dave"]);
  });

  test("an Engineer keeps its own name and gets no --name", () => {
    const target: SessionTarget = { role: "engineer", card: LinearId.parse("A-1") };
    const limits = launchLimits(
      { sessions: {}, chief_of_staff: { display_name: "Boss" } },
      "engineer",
    );
    expect(pairs(claudeArgs(spec(target), ID, "m", false, limits, undefined))).toEqual([
      "--remote-control eng:A-1",
    ]);
  });

  test("the config refuses a bad name", () => {
    for (const bad of ["-x", " x", "", "a".repeat(41), "a/b", "a.b"]) {
      expect(validateConfig("c", { chief_of_staff: { display_name: bad } }).ok).toBe(false);
    }
    expect(validateConfig("c", { chief_of_staff: { display_name: "Dave 2_x-y" } }).ok).toBe(true);
  });
});
