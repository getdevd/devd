import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FixtureManifest } from "../../../scripts/e2e/fixture.ts";

const ID = "123e4567-e89b-42d3-a456-426614174000";
const ROOT = join(import.meta.dir, "../../../scripts/e2e");

describe("ky fixture", () => {
  test("ky.json holds the pinned manifest", () => {
    const path = join(ROOT, "fixtures/ky.json");
    expect(existsSync(path)).toBe(true);
    const ky: FixtureManifest = JSON.parse(readFileSync(path, "utf8"));
    expect(ky).toEqual({
      repo: "sindresorhus/ky",
      tag: "v2.2.0",
      sha: "3541888878c4d303a8bc2ad61815f4e048f55a5d",
      install: ["sh", "-c", "npm install && npx playwright install chromium firefox webkit"],
      test: [
        "sh",
        "-c",
        "ip link set lo up && npm run build && npx tsc --project tsconfig.test.json && npx ava",
      ],
      limit_s: 600,
    });
  });

  test("no fixture's test command is only a build", () => {
    const dir = join(ROOT, "fixtures");
    const buildOnly = readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .filter((f) => {
        const m: FixtureManifest = JSON.parse(readFileSync(join(dir, f), "utf8"));
        return /^(npm|bun|pnpm) run build$/.test(m.test.join(" "));
      });
    expect(buildOnly).toEqual([]);
  });

  test("kyCard names the run id and the file, and rejects a bad id", async () => {
    const mod = await import("../../../scripts/e2e/cards/ky.ts").catch(() => null);
    expect(mod?.kyCard).toBeDefined();
    if (!mod) throw new Error("no module");
    const card = mod.kyCard(ID);
    expect(card.title).toContain(ID);
    for (const s of [ID, "source/run-url.ts", "runUrl", "https://example.test/run/"])
      expect(card.body).toContain(s);
    expect(() => mod.kyCard("nope")).toThrow("bad run id");
  });

  test("no bun test file sits under hidden/", () => {
    const names = readdirSync(join(ROOT, "hidden"), { recursive: true }).map(String);
    expect(names.filter((n) => /(\.test|_test|\.spec|_spec)\.ts$/.test(n))).toEqual([]);
  });
});
