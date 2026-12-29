import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { draftRecords } from "../../../src/core/card-criteria.ts";
import type { ReplayPorts } from "../../../src/eval/roadmap-case.ts";
import { criterionRecord } from "../../helpers/criteria.ts";

const ROOT = join(import.meta.dir, "../../..");
const card = (...criteria: string[]) =>
  `## Goal\n\ng\n\n## Decided\n\nD1 | scope: any | topic: t | reason: r\n\n## Acceptance criteria\n\n${criteria
    .map((c, i) => criterionRecord(i + 1, c))
    .join("\n")}\n`;

async function mod() {
  const m = await import("../../../src/eval/roadmap-case.ts").catch(() => null);
  expect(m?.gradeRoadmap).toBeDefined();
  if (m === null) throw new Error("roadmap-case.ts is missing");
  return m;
}

const free = card("[pre-merge] The page shows a Save button.\n   pass: the button is visible");

describe("a success check states the pass result, not a command", () => {
  test("the grader takes a record with no run and no tools, and names a line that is no record", async () => {
    const { RoadmapCase, gradeRoadmap } = await mod();
    const c = RoadmapCase.parse(
      JSON.parse(readFileSync(join(ROOT, "evals/roadmap/cases/one-milestone.json"), "utf8")),
    );
    const out = (text: string) => ({ ...c.reference, cards: [{ file: "/w/c.md", text }] });
    expect(gradeRoadmap(c, out(free))).toEqual([]);
    const old = free.replace(/C1 \| kind: pre-merge \| assert: /, "1. ");
    expect(gradeRoadmap(c, out(old)).join("\n")).toContain("malformed criterion record");
  });

  test("the replay runs a run: hint and lists a check without one as not replayed", async () => {
    const { ReplayCase, checksOf, replayGrade } = await mod();
    const text = card(
      "[unit] a\n   run: `bun test`\n   pass: exit 0",
      "[pre-merge] b\n   pass: a browser shows it",
    );
    const checks = checksOf(text);
    expect(checks.map((k) => k.run)).toEqual(["bun test", undefined]);
    const c = ReplayCase.parse({
      version: 1,
      name: "x",
      brief: "b",
      repos: [{ name: "api", clone: "/c", base: "b0", landed: "l1" }],
      reference: { run: "bun test", pass: "exit 0" },
    });
    const ports: ReplayPorts = {
      prepare: async (_r, commit) => commit,
      exec: async (dir) => (dir === "l1" ? 0 : 1),
      exists: async () => true,
    };
    const r = await replayGrade(c, checks, ports);
    expect(r.checks.map((k) => k.replayable)).toEqual([true, false]);
    expect(r.passed).toBe(true);
  });

  test("a card whose criteria all lack run: is listed as not replayed, with no error", async () => {
    const { ReplayCase, checksOf, replayGrade } = await mod();
    const checks = checksOf(card("[pre-merge] a\n   pass: x", "[unit] b\n   pass: y"));
    const c = ReplayCase.parse({
      version: 1,
      name: "x",
      brief: "b",
      repos: [{ name: "api", clone: "/c", base: "b0", landed: "l1" }],
      reference: { run: "bun test", pass: "exit 0" },
    });
    const ports: ReplayPorts = {
      prepare: async (_r, commit) => commit,
      exec: async (dir) => (dir === "l1" ? 0 : 1),
      exists: async () => true,
    };
    expect(checks).toHaveLength(2);
    const r = await replayGrade(c, checks, ports).catch(() => null);
    expect(r?.checks.map((k) => k.replayable)).toEqual([false, false]);
    expect(r?.passed).toBe(true);
  });

  test("spec review gives no no-command FAIL, and fails a slow post-merge criterion", async () => {
    const { fitFindings } = await import("../../../src/pmv/pmv.ts");
    const { withEnvironmentFindings } = await import("../../../src/cli/review-spec.ts");
    const plain = card(
      "[unit] a",
      "[post-merge] The log shows a line.\n   pass: the line is there",
    );
    expect(withEnvironmentFindings("VERDICT: PASS", plain, undefined)).not.toContain("no command");
    for (const slow of ["browser", "computer-use", "network", "long-run"]) {
      const f = fitFindings(
        draftRecords(card(`[post-merge] it works.\n   tools: ${slow}\n   pass: ok`)),
      ).join("\n");
      expect(f).toContain("FAIL");
      expect(f).toContain("phases that have them");
    }
    expect(fitFindings(draftRecords(card("[post-merge] it works.\n   pass: ok")))).toEqual([]);
  });

  test("the skill and the checker prompt say the agent picks the means", () => {
    for (const file of ["roles/planner.md", "roles/verifier.md"]) {
      const t = readFileSync(join(ROOT, file), "utf8");
      expect(t).toMatch(/pick(s)? the means/);
      expect(t).not.toMatch(/(requires?|must hold|must have) (a )?`?(run|tools):/i);
    }
  });
});
