import { join } from "node:path";
import { FakeClock } from "../../src/core/clock.ts";
import type { Config } from "../../src/core/config.ts";
import { type Finding, type GapRow, Store } from "../../src/core/store.ts";
import { tempDir } from "./tmp.ts";

export const HOUR = 3_600_000;
/** 10:00 UTC: outside the default quiet hours. */
const T0 = Date.UTC(2026, 11, 9, 10, 0);
export const config: Config = {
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
};

/** A store with a fake clock and a way to file findings the way `devd retro finding add` does. */
export function findingWorld(start = T0) {
  const clock = new FakeClock(start);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const file = (name: string, over: Partial<Finding> = {}, state: GapRow["state"] = "open") =>
    store.saveGap({
      project: "",
      cause_kind: "pattern",
      resource: name,
      state,
      cards: [],
      count_at_report: 0,
      waiting_at: state === "open" ? clock.now() : null,
      landed_at: null,
      finding: {
        cause: `cause of ${name}`,
        fix: `fix of ${name}`,
        shapes: ["s1"],
        cost: { idle_slot_hours: 6, rows: 170 },
        run: "retro:2026-12-09",
        ...over,
      },
    });
  const gap = (id: number) => {
    const g = store.listGaps().find((x) => x.id === id);
    if (g === undefined) throw new Error(`no gap ${id}`);
    return g;
  };
  const toOwner = () => store.messagesOf(["owner"]).filter((m) => m.from_addr === "tick");
  return { store, clock, file, gap, toOwner };
}
