import { expect, test } from "bun:test";
import { claudeRunner } from "../../../src/sessions/claude/runner.ts";

/** Loads inside the test, so a base without the module fails by assertion. */
async function pick(platform: NodeJS.Platform) {
  const mod = await import("../../../src/sessions/macos/runner.ts").catch(() => null);
  expect(mod?.runnerForPlatform).toBeDefined();
  return { chosen: mod?.runnerForPlatform(platform), macos: mod?.macosRunner };
}

test("darwin gives macosRunner", async () => {
  const { chosen, macos } = await pick("darwin");
  expect(macos).toBeDefined();
  expect(chosen).toBe(macos);
});

test("linux gives claudeRunner", async () => {
  expect((await pick("linux")).chosen).toBe(claudeRunner);
});

test("any other platform keeps claudeRunner", async () => {
  expect((await pick("freebsd")).chosen).toBe(claudeRunner);
});

/** Loads inside the test, so a base without the export fails by assertion. */
async function wiring(platform: NodeJS.Platform) {
  const mod = await import("../../../src/cli/main.ts").catch(() => null);
  expect(mod?.runtimeWiring).toBeDefined();
  return mod?.runtimeWiring(platform).runner;
}

test("the CLI wiring gets macosRunner on darwin and claudeRunner elsewhere", async () => {
  const macos = (await pick("darwin")).macos;
  expect(macos).toBeDefined();
  expect(await wiring("darwin")).toBe(macos);
  expect(await wiring("linux")).toBe(claudeRunner);
  expect(await wiring("freebsd")).toBe(claudeRunner);
});
