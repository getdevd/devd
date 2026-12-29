import { describe, expect, test } from "bun:test";
import type { Config } from "../../../src/core/config.ts";

async function load() {
  const mod = await import("../../../src/core/quiet-hours.ts").catch(() => null);
  expect(mod?.inQuietHours).toBeDefined();
  if (mod === null) throw new Error("src/core/quiet-hours.ts is missing");
  return mod.inQuietHours;
}

const at = (iso: string) => Date.parse(`${iso}Z`);
const day = "2027-01-15T";

describe("inQuietHours", () => {
  const cases: [string, Config, string, boolean][] = [
    ["default", {}, "21:59", false],
    ["default", {}, "22:00", true],
    ["default", {}, "07:59", true],
    ["default", {}, "08:00", false],
    ["kolkata", { em: { timezone: "Asia/Kolkata" } }, "16:29", false],
    ["kolkata", { em: { timezone: "Asia/Kolkata" } }, "16:30", true],
    ["kolkata", { em: { timezone: "Asia/Kolkata" } }, "02:29", true],
    ["kolkata", { em: { timezone: "Asia/Kolkata" } }, "02:30", false],
    ["day window", { em: { quiet_start: "09:00", quiet_end: "17:00" } }, "08:59", false],
    ["day window", { em: { quiet_start: "09:00", quiet_end: "17:00" } }, "09:00", true],
    ["day window", { em: { quiet_start: "09:00", quiet_end: "17:00" } }, "16:59", true],
    ["day window", { em: { quiet_start: "09:00", quiet_end: "17:00" } }, "17:00", false],
    ["equal ends", { em: { quiet_start: "10:00", quiet_end: "10:00" } }, "10:00", false],
    ["equal ends", { em: { quiet_start: "10:00", quiet_end: "10:00" } }, "22:00", false],
  ];
  test.each(cases)("%s at %s UTC", async (_n, config, time, want) => {
    expect((await load())(config, at(`${day}${time}:00`))).toBe(want);
  });

  test("New York across the clock change", async () => {
    const f = await load();
    const ny: Config = { em: { timezone: "America/New_York" } };
    expect(f(ny, at("2027-03-13T12:59:00"))).toBe(true);
    expect(f(ny, at("2027-03-13T13:00:00"))).toBe(false);
    expect(f(ny, at("2027-03-14T11:59:00"))).toBe(true);
    expect(f(ny, at("2027-03-14T12:00:00"))).toBe(false);
  });
});
