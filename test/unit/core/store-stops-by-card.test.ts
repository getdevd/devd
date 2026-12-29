import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { metricsCommand } from "../../../src/cli/metrics.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const SINCE = NOW + 1000;

function world() {
  const clock = new FakeClock(NOW);
  const opened = Store.open(join(tempDir(), "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  return {
    store,
    clock,
    session(id: string, card: string | null) {
      store.insertSession({
        session_id: id,
        name: id,
        role: "engineer",
        card_id: card,
        project: "devd",
        machine: "hq",
        runtime: "claude",
        handle: `h-${id}`,
        cwd: "/r",
        status: "running",
        started_at: NOW,
      });
    },
    event(kind: string, data: Record<string, string>, at: number) {
      clock.advance(at - clock.now());
      store.appendEvent(kind, data);
    },
  };
}

describe("Store.countStopsByCard", () => {
  test("counts blocks, resumes and owner prompts per card, inside the window only", () => {
    const w = world();
    expect(typeof w.store.countStopsByCard).toBe("function");
    w.session("sa", "MOX-1");
    w.session("sa2", "MOX-1");
    w.session("sb", "MOX-2");
    w.session("tl", null);
    // MOX-1: 2 blocks, 3 resumes (two sessions), 1 prompt in the window; 1 of each before it.
    w.event("card.blocked", { card: "MOX-1" }, NOW + 10);
    w.event("session.resume", { session: "sa" }, NOW + 20);
    w.event("owner_prompt", { session: "sa" }, NOW + 30);
    w.event("card.blocked", { card: "MOX-1" }, SINCE + 1);
    w.event("card.blocked", { card: "MOX-1" }, SINCE + 2);
    w.event("session.resume", { session: "sa" }, SINCE + 3);
    w.event("session.resume", { session: "sa" }, SINCE + 4);
    w.event("session.resume", { session: "sa2" }, SINCE + 5);
    w.event("owner_prompt", { session: "sa2" }, SINCE + 6);
    // MOX-2: one prompt only. A session of no card and a card with no event add nothing.
    w.event("owner_prompt", { session: "sb" }, SINCE + 7);
    w.event("owner_prompt", { session: "tl" }, SINCE + 8);
    const grouped = w.store.countStopsByCard(SINCE);
    expect(grouped.get("MOX-1")).toEqual({ blocks: 2, resumes: 3, owner_prompts: 1 });
    expect(grouped.get("MOX-2")).toEqual({ blocks: 0, resumes: 0, owner_prompts: 1 });
    expect(grouped.has("MOX-3")).toBe(false);
    // With no since, every event counts.
    expect(w.store.countStopsByCard().get("MOX-1")).toEqual({
      blocks: 3,
      resumes: 4,
      owner_prompts: 2,
    });
  });

  test("the metrics report issues the same number of event queries for 5 cards and for 50", async () => {
    const counts: number[] = [];
    for (const cards of [5, 50]) {
      const home = tempDir();
      mkdirSync(join(home, ".devd"));
      writeFileSync(join(home, ".devd", "config.json"), "{}");
      const clock = new FakeClock(NOW);
      const opened = Store.open(join(home, ".devd", "devd.db"), clock);
      if (!opened.ok) throw new Error(opened.error.kind);
      const store = opened.value;
      for (let i = 0; i < cards; i++) {
        const card = `MOX-${i + 1}`;
        store.upsertCard({
          card_id: CardId.parse(card),
          repo: "devd",
          card_class: null,
          spawn_time: NOW,
          merge_time: null,
          wall_time_ms: null,
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 0,
        });
        store.insertSession({
          session_id: `s${i}`,
          name: `s${i}`,
          role: "engineer",
          card_id: card,
          project: "devd",
          machine: "hq",
          runtime: "claude",
          handle: `h${i}`,
          cwd: "/r",
          status: "running",
          started_at: NOW,
        });
        store.appendEvent("card.blocked", { card });
        store.appendEvent("session.resume", { session: `s${i}` });
        store.appendEvent("owner_prompt", { session: `s${i}` });
      }
      store.close();
      let out = "";
      const nope = () => {
        throw new Error("not used");
      };
      const deps: CliDeps = {
        clock,
        env: { HOME: home },
        cwd: "/nonexistent",
        out: (t) => {
          out += t;
        },
        err: () => {},
        which: () => null,
        tracker: nope,
        reviewer: nope,
        verifyResults: nope,
        runner: nope,
        git: nope,
        codeHost: nope,
        readStdin: async () => "",
      };
      const spy = spyOn(Database.prototype, "query");
      try {
        expect(await metricsCommand([], deps)).toBe(0);
        counts.push(spy.mock.calls.filter(([sql]) => /\bevents\b/.test(sql)).length);
      } finally {
        spy.mockRestore();
      }
      expect(out).toContain(`over ${cards} card(s)`);
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[1]).toBe(counts[0]);
  });
});
