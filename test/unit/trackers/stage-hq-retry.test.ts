import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import type { CardAccess } from "../../../src/trackers/cards.ts";
import { type HqStages, moveStage } from "../../../src/trackers/stage.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

function worker() {
  const opened = Store.open(join(tempDir(), "devd.db"), new FakeClock(1_800_000_000_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const sent: { from: string; to: string }[] = [];
  let fail = true;
  const hq: HqStages = {
    send: async (d) => {
      sent.push({ from: d.from, to: d.to });
      return fail ? "down" : null;
    },
    warn: () => {},
  };
  return { store: opened.value, hq, sent, up: () => (fail = false) };
}

describe("a worker's stage change that HQ did not take", () => {
  test("a repeated command sends the stage the first one read", async () => {
    const w = worker();
    w.store.setCardStage("A-1", "todo", "in_progress", "seed");
    w.store.setWrittenStage("A-1", "in_progress");
    const cache = { store: w.store, clock: new FakeClock(1_800_000_000_000) };
    const access: CardAccess = {
      name: "c",
      keyless: true,
      connection: { kind: "linear", workspace: "w", team: "A", api_key_env: "K", states: STATES },
    };
    const a = await moveStage(cache, access, "A-1", "in_review", "r", { hq: w.hq });
    expect(a.failure).toBe("down");
    w.up();
    await moveStage(cache, access, "A-1", "in_review", "r", { hq: w.hq });
    expect(w.sent.map((s) => s.from)).toEqual(["in_progress", "in_progress"]);
    expect(w.store.cardTrackerRow("A-1")?.written_stage).toBe("in_review");
  });
});
