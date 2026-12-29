import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { devdHome } from "../../src/core/config.ts";

test("a test run has a temporary HOME that both HOME and the account lookup name", () => {
  // hygiene-allow machine-env: the test checks the run's own HOME.
  const home = process.env.HOME ?? "";
  expect(basename(home)).toStartWith("devd-test-home-");
  expect(homedir()).toBe(home);
  expect(devdHome({})).toBe(`${home}/.devd`);
  expect(existsSync(home) && readdirSync(home).length === 0).toBe(true);
});
