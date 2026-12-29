/** The daily retro.summary holds the pattern list of `devd retro patterns` for the same moment. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Config } from "../../../src/core/config.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import { tempDir } from "../../helpers/tmp.ts";

/**
 * The helpers load when a test asks for them. A tree without the patterns module fails each
 * test by this assertion, not by an import error that ends the whole file.
 */
const loaded = await import("../../helpers/patterns-kit.ts").catch(() => null);
const kit = () => {
  expect(loaded).not.toBeNull();
  if (loaded === null) throw new Error("the patterns module does not exist");
  return loaded;
};

const config: Config = {
  connections: {},
  projects: {},
  em: { timezone: "UTC", quiet_start: "01:00", quiet_end: "02:00" },
  retro: { enabled: true, hour: 9 },
};

describe("patterns in summary", () => {
  test("the stored list equals the same-window report, ids included", async () => {
    const home = tempDir();
    const store = kit().loadPatternFixture(join(home, "devd.db"), kit().patternFixture());
    const ctx: RetroDeps = {
      config,
      store,
      env: { HOME: home, DEVD_HOME: home },
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      stop: async () => null,
      fail: (f) => {
        throw new Error(f);
      },
    };
    await retroStep(ctx, kit().END);
    const [summary, ...rest] = store.eventsOfKind("retro.summary");
    expect(rest).toEqual([]);
    const at = store.now();
    expect(summary?.data.patterns).toEqual(
      JSON.parse(JSON.stringify(kit().patternReport(store, at).patterns)),
    );
    expect(JSON.stringify(summary?.data.patterns)).toContain("idle_slot_hours");
    store.close();
  });
});
