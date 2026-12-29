/** The cron entries of the disk cleanup: the interval, the boot entry and the refused values. */
import { describe, expect, test } from "bun:test";

const BOOT = "@reboot $HOME/.devd/bin/disk-cleanup.sh --apply >/dev/null 2>&1";
const run = (h: string) => `17 ${h} * * * $HOME/.devd/bin/disk-cleanup.sh --apply >/dev/null 2>&1`;

describe("cleanupCron", () => {
  test("runs hourly when the interval is unset, and always at boot", async () => {
    const mod = await import("../../../src/machines/cleanup.ts").catch(() => null);
    expect(mod?.cleanupCron).toBeDefined();
    expect(mod?.cleanupCron().split("\n")).toEqual([run("*"), BOOT]);
    expect(mod?.CLEANUP_CRON).toBe(mod?.cleanupCron());
  });

  test("runs every 3 hours when the interval is 3", async () => {
    const mod = await import("../../../src/machines/cleanup.ts").catch(() => null);
    expect(mod?.cleanupCron).toBeDefined();
    expect(mod?.cleanupCron(3).split("\n")).toEqual([run("*/3"), BOOT]);
  });

  test("passes machine disk settings to both scheduled runs", async () => {
    const { cleanupCron } = await import("../../../src/machines/cleanup.ts");
    const cron = cleanupCron(2, {
      warning_free_gib: 40,
      critical_free_gib: 20,
      docker_cache_keep_gb: 8,
    });
    const environment =
      "DEVD_CLEANUP_WARNING_BYTES=42949672960 DEVD_CLEANUP_FLOOR_BYTES=21474836480 DEVD_CLEANUP_CACHE_KEEP_STORAGE=8GB ";
    const command = "$HOME/.devd/bin/disk-cleanup.sh --apply >/dev/null 2>&1";
    expect(cron.split("\n")).toEqual([
      `17 */2 * * * ${environment}${command}`,
      `@reboot ${environment}${command}`,
    ]);
  });

  test("refuses a value under 1, over 24 or not whole", async () => {
    const mod = await import("../../../src/machines/cleanup.ts").catch(() => null);
    expect(mod?.cleanupCron).toBeDefined();
    for (const bad of [0, -1, 1.5, 25, Number.NaN]) {
      expect(() => mod?.cleanupCron(bad)).toThrow("interval_hours");
    }
  });

  test("the config refuses the same values", async () => {
    const { Config } = await import("../../../src/core/config.ts");
    const parse = (v: unknown) => Config.safeParse({ cleanup: { interval_hours: v } }).success;
    expect(parse(3)).toBe(true);
    for (const bad of [0, 1.5, "2"]) expect(parse(bad)).toBe(false);
  });
});
