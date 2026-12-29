import { describe, expect, test } from "bun:test";
import { type FixtureManifest, testCommand } from "../../../scripts/e2e/fixture.ts";
import click from "../../../scripts/e2e/fixtures/click.json" with { type: "json" };
import hono from "../../../scripts/e2e/fixtures/hono.json" with { type: "json" };

const fixtures = { click, hono } satisfies Record<string, FixtureManifest>;

describe("fixture test commands by platform", () => {
  for (const [name, m] of Object.entries(fixtures)) {
    test(`${name}: darwin holds no ip link call`, () => {
      const cmd = testCommand(m, "darwin");
      expect(cmd.join(" ")).not.toContain("ip link");
      expect(cmd.at(-1)).toMatch(/^exec /);
    });
    test(`${name}: linux starts with ip link set lo up`, () => {
      expect(testCommand(m, "linux")[2]).toMatch(/^ip link set lo up && /);
    });
  }
});
