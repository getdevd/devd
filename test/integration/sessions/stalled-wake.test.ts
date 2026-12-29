import { describe, expect, test } from "bun:test";
import type { PaneReading } from "../../../src/sessions/runner.ts";
import { row } from "../../helpers/auto-resume.ts";
import {
  ago,
  pane,
  type Role,
  resumed,
  say,
  scene,
  TEXT,
} from "../../helpers/stalled-wake-scene.ts";

describe("devd poll wakes a TL, EM or Engineer that the machine shows to be waiting", () => {
  const woken: Role[] = ["tl", "em", "engineer"];
  for (const role of woken) {
    for (const age of [300, 301]) {
      test(`${role}: a message ${age} s old and ${age} s of quiet stops and resumes it once`, async () => {
        const { t, id, name } = await scene(role);
        say(t, name);
        ago(t, age);
        pane(t, age);
        const res = await t.cli(["poll"]);
        expect(res.err).toBe("");
        expect(t.runner.stops).toEqual([id]);
        expect(resumed(t)).toEqual([id]);
        expect(t.runner.resumes[0]?.spec.firstMessage).toContain(TEXT);
        expect(row(t, id)).toMatchObject({ status: "running", idle_since: null });
        // The wake path types nothing and reads plain text only.
        expect(t.runner.keysCalls).toEqual([]);
        expect(t.runner.paneCalls.every((c) => c.styled === undefined)).toBe(true);
      });
    }

    const refused: [string, number | null, number, PaneReading["tool_running"]][] = [
      ["quiet 299 s with a message 300 s old", 300, 299, false],
      ["a message 299 s old with quiet 300 s", 299, 300, false],
      ["a tool running at quiet 300 s", 300, 300, true],
      ["a tool running at quiet 899 s", 900, 899, true],
      ["a tool running at quiet 900 s", 900, 900, true],
      ["a tool running at quiet 901 s", 901, 901, true],
      ["a tool running at quiet 3600 s", 3600, 3600, true],
      ["no pending message", null, 600, false],
    ];
    for (const [what, age, quiet, tool] of refused) {
      test(`${role}: ${what} is not resumed`, async () => {
        const { t, id, name } = await scene(role);
        if (age !== null) {
          say(t, name);
          ago(t, age);
          // This test is about the wake, not the no-progress rule: the Engineer made progress.
          t.db((s) => s.restartProgress(id));
        }
        pane(t, quiet, tool);
        const res = await t.cli(["poll"]);
        expect(res.err).toBe("");
        expect(t.runner.stops).toEqual([]);
        expect(t.runner.resumes).toEqual([]);
      });
    }

    const unreadable: [number, boolean][] = [
      [299, false],
      [300, false],
      [899, false],
      [900, true],
    ];
    for (const [quiet, wakes] of unreadable) {
      test(`${role}: with the process list unreadable, quiet ${quiet} s ${wakes ? "resumes" : "does not resume"} it`, async () => {
        const { t, id, name } = await scene(role);
        say(t, name);
        ago(t, 901);
        pane(t, quiet, null);
        await t.cli(["poll"]);
        expect(t.runner.resumes.map((r) => r.session.sessionId)).toEqual(wakes ? [id] : []);
        expect(t.runner.stops).toEqual(wakes ? [id] : []);
      });
    }

    test(`${role}: a failed pane reading resumes nothing and warns once`, async () => {
      const { t, name } = await scene(role);
      say(t, name);
      ago(t, 901);
      t.runner.paneReading = "fails";
      const res = await t.cli(["poll"]);
      expect(t.runner.stops).toEqual([]);
      expect(t.runner.resumes).toEqual([]);
      const warnings = res.err
        .split("\n")
        .filter((l) => l.includes("could not read how long") && !l.includes("pane check"));
      expect(warnings).toHaveLength(1);
    });
  }

  test("a TL with idle_since set and no wait is not resumed; the poll backstop owns it", async () => {
    const { t, id, name } = await scene("tl");
    t.db((s) => s.setIdleSince(id, 5));
    say(t, name);
    t.runner.paneReading = "fails";
    const res = await t.cli(["poll"]);
    expect(res.err).toContain("could not read how long");
    expect(t.runner.stops).toEqual([]);
    expect(resumed(t)).toEqual([]);
  });
});
