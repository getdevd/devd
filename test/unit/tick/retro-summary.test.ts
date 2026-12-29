/** The retro summary: one complete `retro.summary` per period, from the measures, with or without a model run. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import type { Config } from "../../../src/core/config.ts";
import type { Store } from "../../../src/core/store.ts";
import { patternReport } from "../../../src/metrics/patterns.ts";
import { retroReport } from "../../../src/metrics/retro-measures.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { type RetroDeps, retroStep } from "../../../src/tick/retro.ts";
import { fixture } from "../../helpers/retro-fixture.parser.ts";
import { loadRetroFixture } from "../../helpers/retro-store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
/** 2026-12-08 23:00 UTC: after the retro hour, outside the quiet hours below. */
const NOW = fixture.end;
const PERIOD = "2026-12-08";

const base: Config = {
  connections: {},
  projects: {},
  em: { timezone: "UTC", quiet_start: "01:00", quiet_end: "02:00" },
  retro: { enabled: true, hour: 9 },
  models: { retro: "claude-opus-5-5" },
};

function world(config: Config, onSpawn: (store: Store) => number) {
  const home = tempDir();
  const store = loadRetroFixture(join(home, "devd.db"), fixture);
  const ctx: RetroDeps = {
    config,
    store,
    env: { HOME: home, DEVD_HOME: home },
    spawn: async () => {
      const exitCode = onSpawn(store);
      return { exitCode, stdout: "", stderr: exitCode === 0 ? "" : "refused" };
    },
    stop: async () => null,
    fail: () => {},
  };
  const summaries = () => store.eventsOfKind("retro.summary");
  return { store, ctx, summaries };
}

/** The `devd retro measures --json` object for the time of the event, with the period added. */
function measuresAt(store: Store, config: Config, at: number) {
  return z.record(z.string(), z.json()).parse({
    period: PERIOD,
    ...retroReport(store, config, at),
    patterns: patternReport(store, at).patterns,
  });
}

/** A running retro session row for the period. */
function sessionRow(store: Store, status: "running" | "gone") {
  store.insertSession({
    session_id: "retro-session",
    name: `retro:${PERIOD}`,
    role: "retro",
    card_id: null,
    project: null,
    machine: "hq",
    runtime: "fake",
    handle: "retro",
    cwd: "/w",
    status,
    started_at: NOW,
    secret_hash: hashSessionSecret("s"),
  });
}

describe("the stored retro summary", () => {
  /** The one stored summary: its data equals the measures at the time of the event. */
  const complete = (w: ReturnType<typeof world>, config: Config) => {
    const stored = w.summaries();
    expect(stored).toHaveLength(1);
    const [event] = stored;
    expect(event?.data).toEqual(measuresAt(w.store, config, event?.at ?? 0));
    expect(event?.data.period).toBe(PERIOD);
    expect(Object.keys(event?.data ?? {})).toEqual(
      expect.arrayContaining(["period", "days", "end", "groups", "top_sessions", "requests"]),
    );
  };

  test("a finished session stores one complete summary, however many ticks follow", async () => {
    const w = world(base, (s) => {
      sessionRow(s, "gone");
      return 0;
    });
    for (const n of [0, 1, 2]) await retroStep(w.ctx, NOW + n * HOUR);
    complete(w, base);
    const text = w.store.messagesOf(["em"]).find((m) => m.from_addr === "devd")?.text ?? "";
    for (const group of ["autonomy:", "throughput:", "efficiency:", "tokens:"])
      expect(text.split("\n")).toContain(group);
    expect(text).toContain("requests raised to the owner");
  });

  test("a start that failed 3 times stores one complete summary", async () => {
    const w = world(base, () => 1);
    for (const n of [0, 1, 2, 3]) await retroStep(w.ctx, NOW + n * 10 * 60_000);
    expect(w.store.eventsOfKind("retro.start")).toHaveLength(0);
    expect(w.store.eventsOfKind("retro.start-failed")).toHaveLength(3);
    complete(w, base);
  });

  test("no session because no retro model resolves still stores the summary", async () => {
    const { models: _models, ...noModel } = base;
    const w = world(noModel, () => 0);
    for (const n of [0, 1]) await retroStep(w.ctx, NOW + n * HOUR);
    expect(w.store.eventsOfKind("retro.start")).toHaveLength(0);
    complete(w, noModel);
  });

  test("a running session stores none until it ends", async () => {
    const w = world(base, (s) => {
      sessionRow(s, "running");
      return 0;
    });
    for (const n of [0, 1]) await retroStep(w.ctx, NOW + n * HOUR);
    expect(w.summaries()).toHaveLength(0);
    w.store.recordSessionExit("retro-session", "stop");
    await retroStep(w.ctx, NOW + 3 * HOUR);
    complete(w, base);
  });
});
