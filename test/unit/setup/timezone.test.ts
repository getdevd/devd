import { expect, test } from "bun:test";

async function load() {
  const mod = await import("../../../src/setup/timezone.ts").catch(() => null);
  expect(mod?.isUtcName).toBeDefined();
  if (mod === null) throw new Error("src/setup/timezone.ts is missing");
  return mod;
}

test("every UTC name and the empty string count as UTC; a real zone does not", async () => {
  const { isUtcName } = await load();
  for (const z of [
    "UTC",
    "Etc/UTC",
    "Etc/UCT",
    "UCT",
    "Etc/GMT",
    "GMT",
    "Etc/Universal",
    "Universal",
    "Etc/Zulu",
    "Zulu",
    "",
  ])
    expect(isUtcName(z)).toBe(true);
  for (const z of ["Europe/London", "America/Chicago", "Asia/Kolkata"])
    expect(isUtcName(z)).toBe(false);
});

test("a zone is valid only when Intl accepts it", async () => {
  const { isValidZone } = await load();
  expect(isValidZone("Asia/Kolkata")).toBe(true);
  expect(isValidZone("Not/AZone")).toBe(false);
});
