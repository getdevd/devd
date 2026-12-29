/** The retro input file holds the patterns and the measures, and a long blocker list never cuts them. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Config } from "../../../src/core/config.ts";
import { MAX_INPUT_CHARS, retroInput } from "../../../src/tick/retro.ts";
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

const config: Config = { connections: {}, projects: {} };

describe("retroInput", () => {
  test("holds the patterns of the week and the four measure groups", () => {
    const store = kit().loadPatternFixture(join(tempDir(), "devd.db"), kit().patternFixture());
    const input = retroInput(store, "2026-12-08", kit().END, config);
    expect(input.patterns).toEqual(kit().patternReport(store, kit().END));
    expect(input.patterns.patterns.length).toBeGreaterThan(5);
    expect(input.measures?.groups.map((g) => g.name)).toEqual([
      "autonomy",
      "throughput",
      "efficiency",
      "tokens",
    ]);
    store.close();
  });

  test("over the size limit it keeps every pattern and measure and loses blocker texts", () => {
    const path = join(tempDir(), "devd.db");
    const store = kit().loadPatternFixture(path, kit().patternFixture());
    const raw = new Database(path);
    raw.exec("BEGIN");
    for (let i = 0; i < 600; i++)
      raw.run("INSERT INTO events (at, kind, data) VALUES (?, 'owner_need.added', ?)", [
        kit().END - 3 * 3_600_000 + i * 1000,
        JSON.stringify({
          card: `A-${i}`,
          project: "p",
          kind: "credential",
          resource: "stripe-key",
          what: "y".repeat(400),
          by: "eng",
        }),
      ]);
    raw.exec("COMMIT");
    const input = retroInput(store, "2026-12-08", kit().END, config);
    expect(JSON.stringify(input).length).toBeLessThanOrEqual(MAX_INPUT_CHARS);
    expect(input.blockers.length).toBeLessThan(600);
    expect(input.patterns).toEqual(kit().patternReport(store, kit().END));
    expect(input.measures?.groups.length).toBe(4);
    store.close();
  });
});
