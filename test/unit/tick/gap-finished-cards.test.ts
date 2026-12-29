/** Finished cards are not blockers: a gap ignores them in its cards and its report. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { gapStep } from "../../../src/tick/gap.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 8, 10, 0);
const config: Config = {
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

function world() {
  const dir = tempDir();
  const path = join(dir, "devd.db");
  const clock = new FakeClock(T0);
  const opened = Store.open(path, clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const raw = new Database(path);
  let sha = 0;
  const setState = (card: string, st: string) =>
    store.upsertTrackerCard({
      connection: "c",
      linear_id: LinearId.parse(card),
      title: `title ${card}`,
      state_id: st,
      state_name: st,
      url: "u",
      refreshed_at: clock.now(),
    });
  const blocked = (card: string, st = "In Progress") => {
    setState(card, st);
    store.insertSession({
      session_id: `s-${card}`,
      name: `eng:${card}`,
      role: "engineer",
      card_id: card,
      project: "p",
      machine: "hq",
      runtime: "fake",
      handle: card,
      cwd: dir,
      status: "running",
      started_at: T0,
    });
    sha++;
    raw.run(
      "INSERT INTO pmv_verdicts (card_id, commit_sha, verdict, criteria, at) VALUES (?, ?, 'CANNOT_JUDGE', ?, ?)",
      [
        card,
        String(sha).padStart(40, "0"),
        JSON.stringify([
          {
            n: 1,
            verdict: "CANNOT_JUDGE",
            evidence: "e",
            cause: { kind: "credential", resource: "key" },
          },
        ]),
        clock.now(),
      ],
    );
  };
  const reports = () => store.messagesOf(["em"]).filter((m) => m.message_kind === "gap-reported");
  return {
    store,
    clock,
    setState,
    blocked,
    reports,
    step: () => gapStep(store, config, clock.now()),
  };
}

describe("gaps skip finished cards", () => {
  test("no gap opens on cards that are both Done", () => {
    const w = world();
    w.blocked("A-1", "Done");
    w.blocked("A-2", "Done");
    w.step();
    expect(w.store.listGaps()).toEqual([]);
  });

  test("a reported gap whose cards finish drops them and its report, and stays quiet", () => {
    const w = world();
    w.blocked("A-1");
    w.blocked("A-2");
    w.step();
    expect(w.store.listGaps()[0]?.state).toBe("reported");
    expect(w.reports()).toHaveLength(1);
    w.setState("A-1", "Done");
    w.setState("A-2", "Done");
    w.clock.advance(HOUR);
    w.step();
    const g = w.store.listGaps()[0];
    expect(g?.cards).toEqual([]);
    expect(g?.waiting_at).toBeNull();
    w.clock.advance(2 * HOUR);
    w.step();
    expect(w.reports()).toHaveLength(1);
    expect(w.store.gapChanges(g?.id).filter((c) => c.change === "report")).toHaveLength(1);
  });

  test("a report names only the open cards and records their count", () => {
    const w = world();
    w.blocked("A-1", "Done");
    w.blocked("A-2");
    w.blocked("A-3");
    w.step();
    const g = w.store.listGaps()[0];
    expect(g?.cards).toEqual(["A-2", "A-3"]);
    expect(g?.count_at_report).toBe(2);
    expect(w.reports()[0]?.text).toContain("blocks 2 cards");
  });
});
