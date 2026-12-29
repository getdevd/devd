import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cardKey, engineerName, storedKey, verifierName } from "../../../src/core/ids.ts";

const DIRS = ["src/tick", "src/sessions", "src/ship", "src/verify"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("one helper builds every eng: and ver: session name", () => {
  expect(engineerName(cardKey("lower-workspace", "AGX-4"))).toBe("eng:lower-workspace_AGX-4");
  expect(verifierName(storedKey("acme-ai_AGX-4"))).toBe("ver:acme-ai_AGX-4");
});

test("the helpers take the card key type, not a plain string", () => {
  // @ts-expect-error a plain string is not a card key
  const byString: string = engineerName("AGX-4");
  // @ts-expect-error a plain string is not a card key
  const verByString: string = verifierName("AGX-4");
  expect([byString, verByString]).toEqual(["eng:AGX-4", "ver:AGX-4"]);
});

test("no eng: or ver: interpolation stands outside the helper", () => {
  const found: string[] = [];
  for (const dir of DIRS)
    for (const file of files(dir))
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (/\b(eng|ver):\$\{/.test(line)) found.push(`${file}:${i + 1}`);
        });
  expect(found).toEqual([]);
});
