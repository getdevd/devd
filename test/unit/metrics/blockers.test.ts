/** `devd metrics blockers`: the per-day numbers equal the counts made by hand. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { metricsBlockersCommand } from "../../../src/cli/metrics-blockers.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { type BlockerEvent, buildBlockerReport } from "../../../src/metrics/blockers.ts";
import { depsFor, homeWith } from "../../helpers/hq-world.ts";

const DAY = 86_400_000;
const D0 = Date.UTC(2026, 11, 8);
let n = 0;
const ev = (at: number, kind: string, data: Record<string, unknown>): BlockerEvent => ({
  id: ++n,
  at,
  kind,
  data,
});

const events: BlockerEvent[] = [
  // Day 1: manual unblocks before the blocker table: a reopen by a person, a resume override.
  ev(D0 + 1000, "verify.reopened", { card: "A-1", by: "tl:p", reason: "r" }),
  ev(D0 + 2000, "verify.reopened", { card: "A-1", by: "tick", reason: "r" }),
  ev(D0 + 3000, "card.override", { card: "A-1", action: "resume", actor: "tl:p", reason: "r" }),
  ev(D0 + 3001, "session.resume", { session: "s", card: "A-1", override: 3 }),
  // Day 2: two blockers.
  ev(D0 + DAY + 0, "blocker.opened", { blocker: 1, card: "A-1" }),
  ev(D0 + DAY + 1, "blocker.opened", { blocker: 2, card: "A-2" }),
  ev(D0 + DAY + 10, "blocker.delivered", { blocker: 1, card: "A-1", to: "tl" }),
  ev(D0 + DAY + 11, "blocker.delivered", { blocker: 2, card: "A-2", to: "tl" }),
  ev(D0 + DAY + 20 * 60_000, "blocker.closed", { blocker: 1, card: "A-1", kind: "self" }),
  ev(D0 + DAY + 40 * 60_000, "blocker.missed", { blocker: 2, card: "A-2", miss: 1 }),
  ev(D0 + DAY + 50 * 60_000, "blocker.escalated", { blocker: 2, card: "A-2", reason: "tl" }),
  ev(D0 + DAY + 50 * 60_000, "blocker.delivered", { blocker: 2, card: "A-2", to: "em" }),
  ev(D0 + DAY + 60 * 60_000, "blocker.closed", { blocker: 2, card: "A-2", kind: "tl-fix" }),
];

describe("buildBlockerReport", () => {
  const days = buildBlockerReport(events);

  test("a day before the table gives manual unblocks and zeros; a resume override counts once", () => {
    expect(days[0]).toMatchObject({
      day: "2026-12-08",
      opened: 0,
      closed: 0,
      deliveries_to_tl: 0,
      manual_unblocks: 2,
    });
  });

  test("the next day equals the hand count and lists the ids", () => {
    expect(days[1]).toMatchObject({
      day: "2026-12-09",
      opened: 2,
      closed: 2,
      closed_by_self: 1,
      closed_by_tl_fix: 1,
      median_minutes_to_close: 40,
      escalations_by_tl: 1,
      escalations_missing_capability: 0,
      escalations_two_misses: 0,
      deadline_misses: 1,
      deliveries_to_tl: 2,
      deliveries_to_em: 1,
      manual_unblocks: 0,
      opened_ids: [1, 2],
      closed_ids: [1, 2],
    });
  });
});

describe("devd metrics blockers", () => {
  test("--card gives that card's rows and manual unblocks; --json lists the day's ids", () => {
    const home = homeWith({ projects: {} });
    const clock = new FakeClock(D0 + 2 * DAY);
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error("store");
    const store = opened.value;
    const a = store.openBlocker({
      card: "A-1",
      project: "p",
      cause: "c",
      detail: "d",
      remedy_kind: "none",
      remedy: "",
      recheck: '{"kind":"holder-answer"}',
    }).blocker;
    store.openBlocker({
      card: "A-2",
      project: "p",
      cause: "c",
      detail: "d",
      remedy_kind: "none",
      remedy: "",
      recheck: '{"kind":"holder-answer"}',
    });
    store.appendEvent("card.override", { card: "A-1", action: "done", actor: "tl:p", reason: "r" });
    store.appendEvent("card.override", { card: "A-2", action: "done", actor: "tl:p", reason: "r" });
    store.close();
    let out = "";
    const deps = depsFor(
      { home, clock },
      (t) => (out += t),
      () => {},
    );
    expect(metricsBlockersCommand(["--card", "A-1", "--json"], deps)).toBe(0);
    const json = JSON.parse(out);
    expect(json.blockers.map((b: { id: number }) => b.id)).toEqual([a.id]);
    expect(json.manual_unblocks).toHaveLength(1);
    expect(json.days[0].opened_ids).toEqual([a.id]);
  });
});
