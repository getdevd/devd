import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { FixtureManifest } from "../../../scripts/e2e/fixture.ts";

const ID = "123e4567-e89b-42d3-a456-426614174000";
const ROOT = join(import.meta.dir, "../../../scripts/e2e");

describe("click fixture", () => {
  test("click.json holds the pinned manifest", async () => {
    const mod = await import("../../../scripts/e2e/fixtures/click.json", {
      with: { type: "json" },
    }).catch(() => null);
    expect(mod?.default).toBeDefined();
    if (!mod) throw new Error("no module");
    const click = mod.default satisfies FixtureManifest;
    expect(click).toEqual({
      repo: "pallets/click",
      tag: "8.5.1",
      sha: "cf19179e8e2fd54c601378cec9e0d21bb12b6fb1",
      install: ["uv", "sync", "--frozen"],
      test: ["sh", "-c", "ip link set lo up && exec uv run --frozen pytest -q"],
      limit_s: 600,
    });
    expect(Object.keys(click).sort()).toEqual(
      ["install", "limit_s", "repo", "sha", "tag", "test"].sort(),
    );
  });

  test("clickCard names the run id and the file, and rejects a bad id", async () => {
    const mod = await import("../../../scripts/e2e/cards/click.ts").catch(() => null);
    expect(mod?.clickCard).toBeDefined();
    if (!mod) throw new Error("no module");
    const card = mod.clickCard(ID);
    expect(card.title).toContain(ID);
    for (const s of [ID, "src/click/run_url.py", "run_url", "https://example.test/run/"])
      expect(card.body).toContain(s);
    expect(() => mod.clickCard("nope")).toThrow("bad run id");
  });

  test("no bun or python test file sits under hidden/", () => {
    const names = readdirSync(join(ROOT, "hidden"), { recursive: true }).map(String);
    expect(names.filter((n) => /(\.test|_test|\.spec|_spec)\.ts$/.test(n))).toEqual([]);
    expect(names.filter((n) => /(^|\/)test_[^/]*\.py$/.test(n))).toEqual([]);
  });
});
