/** The EM may fix a reversible local config blocker itself, and BLOCKED is for what it cannot clear. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../src/sessions/roles.ts";
import { REPO_ROOT } from "../helpers/paths.ts";
import { tempDir } from "../helpers/tmp.ts";

const autonomy = readFileSync(join(REPO_ROOT, "roles/autonomy.md"), "utf8");
const tl = readFileSync(join(REPO_ROOT, "roles/tl.md"), "utf8");
const em = readFileSync(join(REPO_ROOT, "roles/em.md"), "utf8");
const emReference = readFileSync(join(REPO_ROOT, "roles/em-reference.md"), "utf8");

/** The one line of `text` that holds `needle`, or "". */
function lineWith(text: string, needle: string): string {
  return text.split("\n").find((l) => l.includes(needle)) ?? "";
}

describe("roles text for local config blockers", () => {
  test("autonomy.md pre-approves a reversible local config edit for the em, with its limits", () => {
    const line = lineWith(autonomy, "untracked local config file");
    expect(line).toMatch(/^\d+\. \[em\] /);
    for (const part of [
      "reversible edit",
      "enables a check",
      "on the machine that is affected",
      "one line",
      "keep every existing security control",
      "skips, weakens or waives a gate or a review is not covered",
    ]) {
      expect(line).toContain(part);
    }
  });

  test("em.md keeps the repo-edit ban except for the local config edit", () => {
    expect(lineWith(em, "Never edit a file in a repo or worktree")).toContain(
      "the untracked local config edit above is the one exception",
    );
  });

  test("em.md files the root-cause card in the same turn as the workaround", () => {
    expect(em).toContain("file the root-cause fix card in the same turn as the workaround");
  });

  test("em.md sends BLOCKED only when the blocker is outside its authority", () => {
    const line = lineWith(em, "Send `BLOCKED` when");
    expect(line).toContain("unable to clear the blocker safely within your authority");
    expect(line).toContain("an owner topic, or an unavailable service or access");
  });

  test("em.md release lines match the release decisions", () => {
    for (const bad of [
      "never relay it to the owner",
      "never decide a release question yourself",
      "ask the owner first before a release without a recorded yes",
    ]) {
      expect(em).not.toContain(bad);
    }
    const q = lineWith(em, "A release question from a TL");
    for (const part of ["devd answer <msg-id>", "a standing decision", "devd ask owner"]) {
      expect(q).toContain(part);
    }
    const topics = lineWith(em, "Ask the owner first about");
    expect(topics).toContain("a release with no standing yes");
    expect(topics.split("a release with no standing yes").join("")).not.toContain("a release");
    expect(em).not.toMatch(/\bd-[0-9a-f]{8}\b/);
  });
});

describe("roles text for standing-approved releases", () => {
  test("both release lines name both decisions, hold no release command, and leave the script to the release card's Engineer", () => {
    const lines = [lineWith(em, "A release question from a TL")];
    for (const line of lines) {
      expect(line).not.toBe("");
      for (const part of [
        'when a standing decision in the owner decisions file ~/.devd/decisions.md approves the release and the rules allow, run devd answer <msg-id> "yes"; when no standing decision covers the release, run devd ask owner "<question>"',
        "write in a comment or an answer that a standing decision approved it when one did",
      ]) {
        expect(line).toContain(part);
      }
      expect(line).not.toContain("scripts/release.sh");
      expect(line).not.toContain("devd release run");
    }
  });
});

describe("roles text for the TL ready list", () => {
  test("tl.md keeps 3 to 4 cards ready, in the EM's order", () => {
    const lines = tl.split("\n").filter((l) => l.startsWith("- Keep 3 to 4 cards ready"));
    expect(lines).toHaveLength(1);
    for (const part of [
      "devd card next",
      "block",
      "own pick",
      "any milestone may supply it",
      "For eligible choices read roles/tl-reference.md.",
    ])
      expect(lines[0]).toContain(part);
  });
});

describe("roles text for owner no-waiver orders", () => {
  const sentence =
    "when an owner or project order forbids waivers, fix the finding with a `scope` decision (change the card text) and run `devd review spec` again to a fresh `PASS`.";
  const rule =
    /`waive` for|may waive|may run `devd pmv waive`|To waive a criterion|run `devd pmv waive` yourself/;
  test("roles/tl-reference.md states the no-waiver rule once and the other waive rules point to it", () => {
    const text = readFileSync(join(REPO_ROOT, "roles/tl-reference.md"), "utf8");
    const rule =
      "When an owner or project order forbids waivers, fix the finding with a `scope` decision (change the card text), run `devd review spec` again to a fresh PASS and waive nothing.";
    expect(text.split(rule)).toHaveLength(2);
    expect(text).toContain("under the waiver order rule above");
    expect(text).toContain("Where the rules allow, you run `devd resume`");
  });
  for (const file of ["roles/em.md"]) {
    test(`${file} puts the no-waiver sentence at every waive rule`, () => {
      const lines = readFileSync(join(REPO_ROOT, file), "utf8").split("\n");
      const hits = lines.flatMap((l, i) => (rule.test(l) ? [i] : []));
      expect(hits.length).toBeGreaterThan(0);
      for (const i of hits) {
        const near = `${lines[i]}\n${lines[i + 1] ?? ""}`;
        expect(near).toContain(sentence);
      }
    });
  }
});

describe("roles text for the Planner discussion phase", () => {
  const prompt = (role: "planner" | "em"): string =>
    readFileSync(writeRolePrompt(tempDir(), role), "utf8");

  test("the planner prompt has the discussion rules before the steps", () => {
    const text = prompt("planner");
    const steps = text.indexOf("Steps");
    const rules = text.indexOf("Read the repo, read-only");
    expect(rules).toBeGreaterThan(-1);
    expect(rules).toBeLessThan(steps);
    const before = text.slice(0, steps);
    for (const part of [
      "Ask one question at a time",
      "two or three options",
      "say which you recommend",
      "write no card and no file and run no `devd` command",
      '"plan it"',
      "holds no tracker key",
      "never ask the human for one",
    ]) {
      expect(before).toContain(part);
    }
    expect(text.slice(0, rules)).not.toContain("brainstorm in this chat");
    expect(text).toContain("1. Start from the brainstorm in this conversation.");
  });

  test("the em prompt tells the em to start a planner", () => {
    const line = lineWith(emReference, "devd spawn planner --project");
    for (const part of ["brainstorm", "plan", "roadmap", "--topic", "Claude app"]) {
      expect(line).toContain(part);
    }
    expect(emReference).toContain("devd spawn planner --project <p> --topic");
    expect(emReference).not.toContain("`planner:<p>`");
    expect(lineWith(prompt("em"), "Planner: read roles/em-reference.md")).not.toBe("");
    expect(prompt("em")).not.toContain("devd spawn planner");
  });
});
