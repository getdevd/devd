import { describe, expect, test } from "bun:test";
import type { ExitReason } from "../../../src/core/store.ts";
import { at, kinds, LINE, stale, told, uuid } from "../../helpers/tick-stale-world.ts";

describe("devd tick, stale started cards", () => {
  test("the clock starts at the first stale tick and the notice comes once at 6 h", async () => {
    const w = await stale();
    expect(kinds(w, "tick.stale-seen")).toHaveLength(1);
    expect(told(w)).toEqual([]);
    at(w, 5.99);
    await w.tick();
    expect(told(w)).toEqual([]);
    at(w, 6);
    await w.tick();
    expect(told(w).map((e) => [e.to, e.text])).toEqual([["tl:p", LINE("A-1")]]);
    at(w, 8);
    await w.tick();
    at(w, 12);
    await w.tick();
    expect(told(w)).toHaveLength(1);
  });

  test("an older running row on another machine beats a newer stopped row", async () => {
    const w = await stale();
    w.seed("A-1", "gone", "p", 9_000, "stop");
    w.db((s) => {
      const id = uuid();
      s.insertSession({
        session_id: id,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: "p",
        machine: "w2",
        runtime: "fake",
        handle: id,
        cwd: w.home,
        status: "running",
        started_at: 100,
      });
    });
    at(w, 6.2);
    await w.tick();
    expect(told(w)).toEqual([]);
  });

  const exits: ExitReason[] = ["stop", "wall-time", "done"];
  for (const exit of exits) {
    test(`a newest row gone with ${exit} is flagged after 6 h`, async () => {
      const w = await stale();
      w.seed("A-1", "gone", "p", 5_000, exit);
      at(w, 6);
      await w.tick();
      expect(told(w)).toHaveLength(1);
    });
  }

  test("only the newest row by start time counts", async () => {
    const w = await stale();
    w.seed("A-1", "gone", "p", 9_000, "stop");
    w.seed("A-1", "gone", "p", 4_000, "blocked");
    at(w, 6);
    await w.tick();
    expect(told(w)).toHaveLength(1);
  });
});
