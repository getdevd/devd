import { describe, expect, test } from "bun:test";

import { existsSync } from "node:fs";
import { basename, join } from "node:path";

const ID = "123e4567-e89b-42d3-a456-426614174000";

async function load() {
  const mod = await import("../../../scripts/e2e/cards/hono.ts").catch(() => null);
  expect(mod?.honoCard).toBeDefined();
  if (!mod) throw new Error("no module");
  return mod.honoCard;
}

describe("hono card", () => {
  test("title and body name the run id once and hide the check", async () => {
    const card = (await load())(ID);
    expect(card.title).toBe(`Hono run endpoint ${ID}`);
    expect(card.body.split(ID).length - 1).toBe(1);
    expect(card.body).toContain("src/run-app.ts");
    expect(card.body).toContain("createRunApp");
    expect(card.body).not.toContain("hidden");
    expect(card.body).not.toContain("hono-run");
  });

  test("a bad run id throws", async () => {
    const honoCard = await load();
    expect(() => honoCard("nope")).toThrow("bad run id");
  });

  test("the hidden check file name matches no bun discovery pattern", () => {
    const path = join(import.meta.dir, "../../../scripts/e2e/hidden/hono-run.check.ts");
    expect(existsSync(path)).toBe(true);
    const name = basename(path);
    for (const re of [/\.test\./, /_test\./, /\.spec\./, /_spec\./])
      expect(re.test(name)).toBe(false);
  });
});
