/** The digest names a finding or gap that was reported and has no answer after 48 hours, once. */
import { describe, expect, test } from "bun:test";
import { gapDigestLines } from "../../../src/tick/gap.ts";
import { findingWorld, HOUR } from "../../helpers/finding-world.ts";

function reportedAgo(hours: number) {
  const w = findingWorld();
  const id = w.file("wait-left-to-session", {}, "reported");
  w.store.addGapChange(id, "report", "devd", { message: 1, count: 0 });
  w.clock.advance(hours * HOUR);
  return { w, id };
}

describe("unanswered reports in the digest", () => {
  test("a finding reported 49 hours ago is named once", () => {
    const { w, id } = reportedAgo(49);
    const first = gapDigestLines(w.store, w.clock.now());
    expect(first.lines).toEqual([
      `Finding ${id} was reported over 48 hours ago and has no answer.`,
    ]);
    first.markNamed();
    expect(gapDigestLines(w.store, w.clock.now()).lines).toEqual([]);
  });

  test("one reported 47 hours ago is not named, and an answered one is not", () => {
    expect(gapDigestLines(reportedAgo(47).w.store, reportedAgo(47).w.clock.now()).lines).toEqual(
      [],
    );
    const { w, id } = reportedAgo(49);
    w.store.addGapChange(id, "answer", "owner", { answer: "decline", reason: "x" });
    expect(gapDigestLines(w.store, w.clock.now()).lines).toEqual([]);
  });

  test("a new report of the same finding is named again", () => {
    const { w, id } = reportedAgo(49);
    const first = gapDigestLines(w.store, w.clock.now());
    first.markNamed();
    w.store.addGapChange(id, "report", "devd", { message: 2, count: 0 });
    w.clock.advance(49 * HOUR);
    expect(gapDigestLines(w.store, w.clock.now()).lines).toHaveLength(1);
  });
});
