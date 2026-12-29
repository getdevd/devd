import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { homeWith, run } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const clock = new FakeClock(1_700_000_000_000);

describe("devd sweep-selfcheck", () => {
  test("runs the four idle-stop cases on a config copy and leaves the copy and live config alone", async () => {
    const home = homeWith({ sweep: { idle_minutes: 1 }, machines: { hq: { slots: 1 } } });
    const live = join(home, ".devd", "config.json");
    const liveBefore = readFileSync(live, "utf8");
    const copy = join(tempDir(), "config.json");
    writeFileSync(copy, liveBefore);
    const r = await run(["sweep-selfcheck", copy], { home, clock });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toEqual([
      "case ok  : old keep_running true: kept at 29 minutes, stopped at 31",
      "case ok  : keep_until 2 hours ahead: kept at 31 minutes, stopped after the hold ends",
      "case ok  : keep_until 5 hours ahead: stopped at 31 minutes",
      "case ok  : running session row: not stopped at 3 hours",
    ]);
    expect(readFileSync(copy, "utf8")).toBe(liveBefore);
    expect(readFileSync(live, "utf8")).toBe(liveBefore);
  });

  test("an unreadable copy is a usage error", async () => {
    const home = homeWith({});
    const r = await run(["sweep-selfcheck", join(tempDir(), "none.json")], { home, clock });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("cannot read the config copy");
  });
});
