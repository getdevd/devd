/** A new retro finding goes to a filed card, not to the owner, while the slow loop can solve it. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config } from "../../../src/core/config.ts";
import { addOwnerNeed } from "../../../src/core/owner-need.ts";
import { Store } from "../../../src/core/store.ts";
import { gapStep } from "../../../src/tick/gap.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
/** 10:00 UTC: outside the quiet hours. */
const T0 = Date.UTC(2026, 11, 8, 10, 0);

const configOf = (retro: Record<string, unknown>): Config =>
  Config.parse({
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "A",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
      },
    },
    projects: { p: { repo: "/r", connection: "c" } },
    retro: { hour: 9, ...retro },
  });
const retroOn = configOf({ enabled: true, fix_project: "p" });
const retroNoProject = configOf({ enabled: true });
const retroOff = configOf({ enabled: false, fix_project: "p" });

function world(config: Config) {
  const clock = new FakeClock(T0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const finding = (state: "open" | "reopened") =>
    store.saveGap({
      project: "",
      cause_kind: "pattern",
      resource: "slow-gate",
      state,
      cards: [],
      count_at_report: 0,
      waiting_at: T0,
      landed_at: null,
      finding: {
        cause: "the gate reruns the suite",
        fix: "skip the rerun",
        shapes: ["s-slow-gate"],
        cost: { idle_slot_hours: 6 },
        run: "retro:2026-12-08",
      },
    });
  const blocker = () => {
    for (const card of ["A-1", "A-2"])
      addOwnerNeed(store, {
        card,
        what: `free text of ${card}`,
        env: null,
        machine: "hq",
        project: "p",
        by: "eng",
        kind: "credential",
        resource: "key",
      });
  };
  const sent = (kind: string) =>
    store.messagesOf(["em", "owner"]).filter((m) => m.message_kind === kind);
  const step = () => {
    clock.advance(HOUR);
    return gapStep(store, config, clock.now());
  };
  return { store, finding, blocker, sent, step };
}

describe("the finding report of the gap step", () => {
  test("a new finding is not reported while the retro is on with a fix project; a blocker gap is", () => {
    const w = world(retroOn);
    w.finding("open");
    w.blocker();
    w.step();
    expect(w.sent("finding-reported")).toHaveLength(0);
    expect(w.sent("gap-reported")).toHaveLength(1);
  });

  test.each<[string, Config, "open" | "reopened"]>([
    ["no fix project", retroNoProject, "open"],
    ["the retro off", retroOff, "open"],
    ["a reopened finding with the retro on", retroOn, "reopened"],
  ])("a finding is reported with %s", (_name, config, state) => {
    const w = world(config);
    w.finding(state);
    w.step();
    expect(w.sent("finding-reported")).toHaveLength(1);
  });
});
