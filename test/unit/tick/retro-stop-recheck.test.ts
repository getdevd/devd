import { expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import { tempDir } from "../../helpers/tmp.ts";

function world(promptBeforeStop: boolean) {
  const home = tempDir();
  const clock = new FakeClock(Date.UTC(2026, 11, 24, 10));
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "r1",
    name: "retro:2026-12-23",
    role: "retro",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "r1",
    cwd: "/w",
    status: "running",
    started_at: 1,
  });
  store.setIdleSince("r1", clock.now() - 400_000);
  const stops: string[] = [];
  const ctx: RetroDeps = {
    config: Config.parse({
      connections: {},
      projects: {},
      em: { timezone: "UTC", quiet_start: "00:00", quiet_end: "23:59" },
      retro: { enabled: true, hour: 9 },
    }),
    store: promptBeforeStop
      ? new Proxy(store, {
          // A prompt comes after endIdle read the session and before it marks the stop.
          get(target, prop) {
            if (prop === "markStopping")
              return (id: string, recheck: () => boolean) => {
                target.acceptPrompt(id);
                return target.markStopping(id, recheck);
              };
            const v = Reflect.get(target, prop, target);
            return typeof v === "function" ? v.bind(target) : v;
          },
        })
      : store,
    env: { HOME: home, DEVD_HOME: home },
    spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    stop: async (row, rule) => {
      stops.push(`${row.session_id} ${rule}`);
      return null;
    },
    fail: (f) => {
      throw new Error(f);
    },
  };
  return { ctx, clock, stops, store };
}

test("a prompt taken before the stop keeps the session running", async () => {
  const w = world(true);
  await retroStep(w.ctx, w.clock.now());
  expect(w.stops).toEqual([]);
  expect(w.store.getSession("r1")?.stopping_since).toBeNull();
  expect(w.store.getSession("r1")?.idle_since).toBeNull();
});

test("with no prompt the idle retro is stopped with rule retro-done", async () => {
  const w = world(false);
  await retroStep(w.ctx, w.clock.now());
  expect(w.stops).toEqual(["r1 retro-done"]);
});
