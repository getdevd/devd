import { describe, expect, test } from "bun:test";
import {
  type ActorEvent,
  buildActorReport,
  renderActorReport,
} from "../../../src/metrics/report.ts";

let n = 0;
const ev = (kind: string, at: number, data: Record<string, unknown>): ActorEvent => ({
  id: ++n,
  kind,
  at,
  data,
});
const created = (card: string, actor: string, at = 1) => ev("card.created", at, { card, actor });
const rev = (card: string, at: number, actor?: string) =>
  ev("card.text-rev", at, actor === undefined ? { card } : { card, actor });
const fail = (card: string, at: number) => ev("pmv.verdict", at, { card, verdict: "FAIL" });
const ask = (card: string, at: number) => ev("card.proposed", at, { card });

const starts = new Map([
  ["C1", 10],
  ["C2", 10],
  ["C3", 10],
  ["C4", 10],
]);

describe("the actor report", () => {
  const lines = buildActorReport(
    [
      created("C1", "planner"),
      rev("C1", 5, "planner"),
      rev("C1", 20, "tl:p"),
      fail("C1", 30),
      ask("C1", 40),
      created("C2", "planner"),
      rev("C2", 12, "em"),
      fail("C2", 50),
      created("C3", "tl:p"),
      rev("C3", 5, "em"),
      rev("C3", 15, "planner"),
      ask("C3", 25),
      rev("C3", 26, "tl:p"),
      rev("C4", 15),
      fail("C4", 60),
    ],
    starts,
  );
  const of = (role: string) => lines.find((l) => l.role === role);

  test("counts each role exactly", () => {
    expect(of("planner")).toEqual({
      role: "planner",
      created: 2,
      edits_after_start: 1,
      failed_cards: 1,
    });
    expect(of("tl")).toEqual({ role: "tl", created: 1, edits_after_start: 2, failed_cards: 1 });
    expect(of("em")).toEqual({ role: "em", created: 0, edits_after_start: 1, failed_cards: 1 });
  });

  test("a revision written in the same millisecond after the failure is not blamed", () => {
    const out = buildActorReport(
      [rev("C9", 20, "tl:p"), fail("C9", 30), rev("C9", 30, "em")],
      new Map(),
    );
    expect(out.find((l) => l.role === "tl")?.failed_cards).toBe(1);
    expect(out.find((l) => l.role === "em")?.failed_cards).toBe(0);
  });

  test("a role with no cards shows zero, and a row with no actor is unknown", () => {
    expect(of("eng")).toEqual({ role: "eng", created: 0, edits_after_start: 0, failed_cards: 0 });
    expect(of("unknown")).toEqual({
      role: "unknown",
      created: 0,
      edits_after_start: 1,
      failed_cards: 1,
    });
    expect(renderActorReport(lines)).toContain("unknown: created 0, edits after engineer start 1");
  });
});
