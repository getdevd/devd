/** A retro start that the pass cuts runs on in its own unit: it is no failed try and no summary. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { TickCalls } from "../../../src/tick/calls.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import type { TickSeams } from "../../../src/tick/types.ts";
import { fixture } from "../../helpers/retro-fixture.parser.ts";
import { loadRetroFixture } from "../../helpers/retro-store.ts";
import { tempDir } from "../../helpers/tmp.ts";

// Loaded at run time, so a base without the new module fails by assertion, not at import.
const own = await import("../../../src/tick/start-unit.ts").catch(() => null);

const NOW = fixture.end;
const PERIOD = "2026-12-08";
const config: Config = {
  connections: {},
  projects: {},
  em: { timezone: "UTC", quiet_start: "01:00", quiet_end: "02:00" },
  retro: { enabled: true, hour: 9 },
  models: { retro: "claude-opus-5-5" },
};

function world() {
  const home = tempDir();
  const env = { HOME: home, DEVD_HOME: home };
  const store = loadRetroFixture(join(home, "devd.db"), fixture);
  const clock = new FakeClock(NOW);
  const launched: string[] = [];
  const inline: string[] = [];
  const unused = async () => {
    throw new Error("unused");
  };
  const seams: TickSeams = {
    worker: { live: unused, stopUnit: unused },
    scan: unused,
    raiseCap: unused,
    spawn: async (argv: readonly string[]) => {
      inline.push(argv.join(" "));
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    startUnits: {
      units: {
        platform: "linux",
        launch: (r: { unit: string }) => {
          launched.push(r.unit);
          return true;
        },
        active: (): "live" => "live",
      },
      env,
      exe: ["devd"],
    },
  };
  /** One pass: a new `TickCalls` with 1 s left, as a pass that is nearly over. */
  const pass = async (): Promise<void> => {
    const calls = new TickCalls(clock, { budgetMs: 1_000 });
    const wrapped = calls.seams(seams);
    const ctx: RetroDeps = {
      config,
      store,
      env,
      spawn: (argv, cwd) => wrapped.spawn(argv, cwd),
      stop: async () => null,
      fail: () => {},
    };
    await retroStep(ctx, NOW);
    clock.advance(60_000);
  };
  const unit = own?.startUnitName(env, {
    role: "retro",
    verifier: false,
    id: PERIOD,
    project: "",
    card: "",
  });
  /** The unit reports: what its wrapper writes when the start ends. */
  const report = (exitCode: number): void => {
    if (own === null || unit === undefined) throw new Error("no start unit module");
    own.writeStartResult(own.startDir(env, unit), { exitCode });
  };
  return { store, launched, inline, pass, report };
}

describe("a retro start that the pass cuts", () => {
  test("three passes with no time left write no failed try and no summary", async () => {
    const w = world();
    for (let n = 0; n < 3; n++) await w.pass();
    expect(w.store.eventsOfKind("retro.start-failed")).toHaveLength(0);
    expect(w.store.eventsOfKind("retro.summary")).toHaveLength(0);
    expect(w.store.eventsOfKind("retro.start")).toHaveLength(0);
    // One unit for all three passes, and no start as a child of the pass.
    expect(w.launched).toHaveLength(1);
    expect(w.launched[0]).toContain(PERIOD);
    expect(w.inline).toEqual([]);
  });

  test("when the unit then reports exit 0 the retro session is recorded as started", async () => {
    const w = world();
    for (let n = 0; n < 3; n++) await w.pass();
    expect(w.launched).toHaveLength(1);
    w.report(0);
    await w.pass();
    expect(w.store.eventsOfKind("retro.start")).toHaveLength(1);
    expect(w.store.eventsOfKind("retro.start-failed")).toHaveLength(0);
    expect(w.store.eventsOfKind("retro.summary")).toHaveLength(0);
    expect(w.launched).toHaveLength(1);
  });
});
