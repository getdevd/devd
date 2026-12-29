import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import { tempDir } from "../../helpers/tmp.ts";

test("each past period with a summary is queued once, one with no summary is not", async () => {
  const home = tempDir();
  const clock = new FakeClock(Date.UTC(2026, 11, 24, 10));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const ctx: RetroDeps = {
    config: Config.parse({
      connections: {},
      projects: {},
      em: { timezone: "UTC", quiet_start: "00:00", quiet_end: "23:59" },
      retro: { enabled: true, hour: 9 },
      models: { retro: "claude-opus-5-5" },
    }),
    store,
    env: { HOME: home, DEVD_HOME: home },
    spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    stop: async () => null,
    fail: (f) => {
      throw new Error(f);
    },
  };
  for (const period of ["2026-12-20", "2026-12-22", "2026-12-23"]) {
    store.appendEvent("retro.start", { period });
    store.appendEvent("retro.summary", { period });
  }
  store.appendEvent("retro.start", { period: "2026-12-21" });
  const queued = () => store.eventsOfKind("retro.solve-queued").map((e) => e.data.period);
  await retroStep(ctx, clock.now());
  expect(queued()).toEqual(["2026-12-23", "2026-12-22", "2026-12-20"]);
  await retroStep(ctx, clock.now());
  expect(queued()).toEqual(["2026-12-23", "2026-12-22", "2026-12-20"]);
});
