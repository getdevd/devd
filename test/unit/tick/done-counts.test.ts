import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "c".repeat(40);

/** The counts; a store without them fails by assertion, not by a TypeError. */
function counts(store: Store) {
  expect(typeof store.doneCounts).toBe("function");
  return store.doneCounts();
}

function fixture() {
  const clock = new FakeClock(0);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession({
    session_id: "em1",
    name: "em",
    role: "em",
    card_id: null,
    project: null,
    machine: "local",
    runtime: "claude",
    handle: "h",
    cwd: "/x",
    status: "running",
    started_at: 0,
  });
  const card = (id: string, mergeTime: number | null) =>
    store.upsertCard({
      card_id: CardId.parse(id),
      repo: "r",
      card_class: null,
      spawn_time: 1,
      merge_time: mergeTime,
      wall_time_ms: null,
      input_tokens: null,
      cache_read_tokens: null,
      cache_creation_tokens: null,
      output_tokens: null,
    });
  card("A-1", 1_000);
  store.appendEvent("card.done", { card: "A-1", session: null });
  card("A-2", null);
  store.appendEvent("card.done", { card: "A-2", session: null, satisfied: COMMIT });
  card("A-3", null);
  store.appendEvent("card.override", {
    card: "A-3",
    connection: "c",
    landing: null,
    action: "done",
    actor: "tl",
    reason: "closed by hand",
  });
  return { store };
}

describe("done counts", () => {
  test("a landed card and an already-satisfied card count apart; an override card counts in neither", () => {
    const { store } = fixture();
    expect(counts(store)).toEqual({ landed: 1, satisfied: 1 });
  });

  test("a repeat event or a refused attempt leaves the counts as they were", () => {
    const { store } = fixture();
    store.appendEvent("card.done", { card: "A-1", session: null });
    store.appendEvent("card.done", { card: "A-2", session: null, satisfied: COMMIT });
    expect(counts(store)).toEqual({ landed: 1, satisfied: 1 });
  });
});
