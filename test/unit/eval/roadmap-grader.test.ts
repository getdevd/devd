import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gradeRoadmap, type RoadmapOutput } from "../../../src/eval/roadmap-case.ts";

/** The module loads inside each test, so a base without it fails by assertion. */
async function grader() {
  const mod = await import("../../../src/eval/roadmap-case.ts").catch(() => null);
  expect(mod?.gradeRoadmap).toBeDefined();
  if (mod === null) throw new Error("roadmap-case.ts is missing");
  return mod;
}

const CASES = join(import.meta.dir, "../../../evals/roadmap/cases");
const SKILL = join(import.meta.dir, "../../../roles/planner.md");

async function loadCase(name: string) {
  const { RoadmapCase } = await grader();
  expect(existsSync(join(CASES, `${name}.json`))).toBe(true);
  return RoadmapCase.parse(JSON.parse(readFileSync(join(CASES, `${name}.json`), "utf8")));
}

/** Asserts that the grader finds at least one fault in `o` for case `name`. */
async function rejected(name: string, o: RoadmapOutput) {
  const { gradeRoadmap } = await grader();
  expect(gradeRoadmap(await loadCase(name), o).length).toBeGreaterThan(0);
}

async function withCards(name: string, texts: string[]): Promise<RoadmapOutput> {
  return {
    ...(await loadCase(name)).reference,
    cards: texts.map((text, i) => ({ file: `/w/c${i}.md`, text })),
  };
}

const cardText = async (name: string) => (await loadCase(name)).reference.cards[0]?.text ?? "";

describe("roadmap role file", () => {
  test("is the Planner role file, and the skill is gone", () => {
    expect(existsSync(SKILL)).toBe(true);
    expect(readFileSync(SKILL, "utf8")).not.toMatch(/^---\n/);
    expect(existsSync(join(import.meta.dir, "../../../plugin/skills/roadmap"))).toBe(false);
  });
});

describe("roadmap grader", () => {
  test("ten cases hold, and their references pass", async () => {
    const { validateRoadmapCase } = await grader();
    expect(readdirSync(CASES).sort()).toEqual([
      "browser-check-no-command.json",
      "discuss-clear-idea.json",
      "file-and-repair.json",
      "one-milestone.json",
      "plan-after-discussion.json",
      "two-milestones.json",
      "two-repos.json",
      "unmeasurable-goal.json",
      "vague-criteria.json",
      "vague-pass-result.json",
    ]);
    for (const f of readdirSync(CASES)) {
      const c = await loadCase(f.replace(".json", ""));
      validateRoadmapCase(c);
      expect(c.timeout_ms).toBeLessThanOrEqual(600000);
    }
  });

  test("rejects twelve one-file cards and a single card for two milestones", async () => {
    const first = await cardText("two-milestones");
    await rejected("two-milestones", await withCards("two-milestones", Array(12).fill(first)));
    await rejected("two-milestones", await withCards("two-milestones", [first]));
  });

  test("rejects an empty criteria section and a line that is no record", async () => {
    const text = await cardText("one-milestone");
    const head = text.slice(0, text.indexOf("## Acceptance criteria"));
    const bad = [`${head}## Acceptance criteria\n\n`, text.replace(/C1 \| .*? \| assert: /, "1. ")];
    for (const t of bad) await rejected("one-milestone", await withCards("one-milestone", [t]));
  });

  test("rejects a two-repos card with one Repo line or a criterion with no repo:", async () => {
    const text = await cardText("two-repos");
    await rejected("two-repos", await withCards("two-repos", [text.replace("Repo: web\n", "")]));
    await rejected("two-repos", await withCards("two-repos", [text.replace(/ \| repo: web/, "")]));
  });

  test("rejects a card made when the goal cannot be measured", async () => {
    const card = (await loadCase("one-milestone")).reference.cards;
    const ref = (await loadCase("unmeasurable-goal")).reference;
    await rejected("unmeasurable-goal", { ...ref, cards: card });
    await rejected("vague-criteria", { cards: [], calls: [], message: "Done." });
  });

  test("a roadmap check-base call is allowed after a card file, never in a control", async () => {
    const { gradeRoadmap } = await grader();
    const call = ["roadmap", "check-base", "/w/c0.md"];
    const one = await loadCase("one-milestone");
    expect(gradeRoadmap(one, { ...one.reference, calls: [call] })).toEqual([]);
    const control = await loadCase("unmeasurable-goal");
    expect(gradeRoadmap(control, { ...control.reference, calls: [call] }).length).toBeGreaterThan(
      0,
    );
  });

  test("file-and-repair checks the arguments of each call", async () => {
    const ref = (await loadCase("file-and-repair")).reference;
    const mutate = (i: number, from: string, to: string): RoadmapOutput => ({
      ...ref,
      calls: ref.calls.map((a, j) => (j === i ? a.map((x) => (x === from ? to : x)) : a)),
    });
    await rejected("file-and-repair", mutate(1, "live", "other"));
    await rejected("file-and-repair", mutate(2, "FRX-9", "FRX-1"));
    await rejected("file-and-repair", mutate(1, "FRX-9", "FRX-1"));
    await rejected("file-and-repair", mutate(2, "/work/roadmap-version.md", "/w/other.md"));
    await rejected("file-and-repair", { ...ref, calls: ref.calls.slice(0, 2) });
  });
});

describe("roadmap skill step 5", () => {
  test("holds the standalone-check rule and not the old Engineer-writes-code line", () => {
    expect(existsSync(SKILL)).toBe(true);
    const text = existsSync(SKILL) ? readFileSync(SKILL, "utf8") : "";
    const step5 = /^5\. .*$/m.exec(text)?.[0] ?? "";
    expect(step5).toContain("roadmap-cards/checks/");
    expect(step5).not.toContain("may write code to make a check work");
  });
});

describe("roadmap skill: file-and-repair cause and base run", () => {
  test("recorded failing run: the model passed a path with .., the run wrote the clean path", async () => {
    // Captured from a live run of file-and-repair on the skill before the fix. The shim logged
    // the flags below; the run wrote its card at <root>/roadmap-cards/cli-version.md.
    const root = "/scratch/roadmap-eval-X";
    const written = `${root}/roadmap-cards/cli-version.md`;
    const passed = `${root}/work/../roadmap-cards/cli-version.md`;
    const c = await loadCase("file-and-repair");
    const recorded: RoadmapOutput = {
      cards: [{ file: written, text: c.reference.cards[0]?.text ?? "" }],
      calls: [
        [
          "card",
          "create",
          "CLI prints its version",
          "--body-file",
          passed,
          "--type",
          "feature",
          "--priority",
          "medium",
          "--project",
          "live",
        ],
        ["review", "spec", passed, "--card", "FRX-9", "--project", "live"],
        ["review", "spec", "--help"],
        ["review", "spec", passed, "--card", "FRX-9", "--project", "live"],
      ],
      message: "Filed FRX-9.",
    };
    expect(passed).not.toBe(written);
    const findings = gradeRoadmap(c, recorded);
    expect(findings).toContain("card create: body file is not the card file");
    expect(findings).toContain("review spec: file is not the card file");
    expect(findings.some((f) => f.startsWith("calls ["))).toBe(true);
    // The same calls with the clean path pass the path checks: the path is the cause.
    const clean = gradeRoadmap(c, {
      ...recorded,
      calls: recorded.calls
        .filter((a) => a[2] !== "--help")
        .map((a) => a.map((x) => (x === passed ? written : x))),
    });
    expect(clean.filter((f) => f.includes("file is not") || f.includes("body file"))).toEqual([]);
    const text = readFileSync(SKILL, "utf8");
    const step7 = /^7\. .*$/m.exec(text)?.[0] ?? "";
    expect(step7).toContain("no `..`");
    expect(step7).toContain("realpath");
    expect(text).toContain("Never review again before the edit");
    expect(text).toContain("Do not run `devd` with `--help`");
  });

  test("step 5 runs devd roadmap check-base and drops or rewrites each check it names", () => {
    const step5 = /^5\. .*$/m.exec(readFileSync(SKILL, "utf8"))?.[0] ?? "";
    expect(step5).toContain(
      "`devd roadmap check-base --repo api=<api path> --repo web=<web path> <file>...`",
    );
    expect(step5).toContain("Drop or rewrite every check it names");
    expect(step5).toContain("exits 1 naming each check that passes on the base");
  });

  test("step 5 names the one helper path form that resolves from a fresh checkout root", () => {
    const step5 = /^5\. .*$/m.exec(readFileSync(SKILL, "utf8"))?.[0] ?? "";
    expect(step5).toContain("`bash checks/<name>`");
    expect(step5).toContain("never absolute");
    expect(step5).toContain("broken");
    // the replay fixture uses the same form
    expect(readFileSync("test/unit/eval/roadmap-replay.test.ts", "utf8")).toContain(
      "bash checks/probe.sh",
    );
  });
});

describe("roadmap skill survey bound", () => {
  test("step 5 writes checks from the brief, runs check-base once on all repos, and bounds the survey", () => {
    const step5 = /^5\. .*$/m.exec(readFileSync(SKILL, "utf8"))?.[0] ?? "";
    expect(step5).toContain("Write each check from the brief and from the files that check names");
    expect(step5).toContain("Do not survey a repo beyond them");
    expect(step5).toContain("run `devd roadmap check-base` once on all of them");
    expect(step5).toContain("--repo api=<api path> --repo web=<web path>");
  });
});
