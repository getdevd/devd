/** A retro day with nothing to decide starts no model session and still stores the summary. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import { END, patternFixture } from "../../fixtures/retro/patterns.ts";
import { loadPatternFixture } from "../../helpers/pattern-store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const config: Config = {
  connections: {},
  projects: {},
  retro: { enabled: true, every: "day", hour: 6 },
  models: { retro: "claude-opus-5-5" },
};

function world(seed: (store: Store) => void) {
  const home = tempDir();
  const clock = new FakeClock(Date.UTC(2026, 11, 9, 10, 0));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  seed(store);
  const spawns: (readonly string[])[] = [];
  const ctx: RetroDeps = {
    config,
    store,
    env: { HOME: home, DEVD_HOME: home },
    spawn: async (argv) => {
      spawns.push(argv);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    stop: async () => null,
    fail: (f) => {
      throw new Error(f);
    },
  };
  return { store, spawns, run: () => retroStep(ctx, clock.now()) };
}

describe("the retro start", () => {
  test("no pattern and no two names: no session, the summary is stored", async () => {
    const w = world((s) => s.addGapResource("p", "credential", "only-one"));
    await w.run();
    expect(w.spawns).toHaveLength(0);
    expect(w.store.eventsOfKind("retro.summary")).toHaveLength(1);
    expect(w.store.eventsOfKind("retro.start")).toHaveLength(0);
    await w.run();
    expect(w.store.eventsOfKind("retro.summary")).toHaveLength(1);
  });

  test("two names of one kind start one session", async () => {
    const w = world((s) => {
      s.addGapResource("p", "credential", "key-a");
      s.addGapResource("p", "credential", "key-b");
    });
    await w.run();
    expect(w.spawns).toHaveLength(1);
  });

  test("one pattern starts one session", async () => {
    const dir = tempDir();
    const path = join(dir, "devd.db");
    loadPatternFixture(path, patternFixture()).close();
    const store = Store.open(path, new FakeClock(END));
    if (!store.ok) throw new Error("store");
    const spawns: (readonly string[])[] = [];
    await retroStep(
      {
        // The fixture ends at 23:00 UTC; no quiet hours keep the start from waiting.
        config: { ...config, em: { quiet_start: "00:00", quiet_end: "00:00" } },
        store: store.value,
        env: { HOME: dir, DEVD_HOME: dir },
        spawn: async (argv) => {
          spawns.push(argv);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        stop: async () => null,
        fail: (f) => {
          throw new Error(f);
        },
      },
      END,
    );
    expect(spawns).toHaveLength(1);
  });
});
