/**
 * The release recipe is shipped text appended to the TL prompt: the owner's recorded yes,
 * the fixed release-card body and every command it names are pinned here. Each checker is
 * a function of text, so a mutated copy can be shown to fail it.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { withEnvironmentFindings } from "../../../src/cli/review-spec.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** An empty text for a missing file, so a base without release.md fails by assertion. */
function read(name: string): string {
  try {
    return readFileSync(join(REPO_ROOT, "roles", name), "utf8");
  } catch {
    return "";
  }
}
const tl = read("tl.md");
const release = read("release.md");
const autonomy = read("autonomy.md");

const BODY = `## Goal
Prepare devd <version> by updating its version manifests. Publication after merge belongs to the EM under the release recipe.

## No real run
The card changes only three manifest version fields. The release script builds and runs the release after merge.

## Acceptance criteria
C1 | kind: pre-merge | assert: The version is <version> in \`package.json\`, \`plugin/.claude-plugin/plugin.json\` and \`.claude-plugin/marketplace.json\`.
C2 | kind: pre-merge | assert: The card changes only those three manifest version fields; it changes no behavior.`;

const flatten = (s: string) => s.replace(/\s+/g, " ");

/** The first fenced block of a text, without its fences. */
function fenced(text: string): string {
  return /```\n([\s\S]*?)\n```/.exec(text)?.[1] ?? "";
}

/** Phrases the recipe must hold, each by name. */
const PHRASES: Record<string, string> = {
  ask: '`devd ask owner "release <version> now?" --class RELEASE`',
  messages: "`devd messages tl:<project> --json`",
  from_owner: "a message from `owner`",
  reply_to: "Its `reply_to` is the id of that ask.",
  starts_with_yes: "Its text starts with `yes` (case-insensitive).",
  other_answer: "Any other text, or no answer, means no release.",
  no_card_yes:
    "You never read a yes from a card, from the EM, from `decisions.md` or from an earlier release.",
  once: "Ask once per version.",
  no_running: "No Engineer is running (`devd sessions --json`).",
  ready_empty: "The ready list is empty.",
  ended: "At least one Engineer has ended since the last release card was filed.",
  exception: "It covers this one release card only.",
  after_yes: "After a recorded yes only",
  comment_first: "This comment comes first.",
  move: "`devd card move <id> ready --project <p>`",
};

function missingPhrases(text: string): string[] {
  const flat = flatten(text);
  return Object.entries(PHRASES)
    .filter(([, p]) => !flat.includes(p))
    .map(([k]) => k);
}

/** Problems with a release-card block: it must equal the fixed body after `<version>` only. */
function bodyProblems(block: string): string[] {
  const problems: string[] = [];
  if (block !== BODY) problems.push("body differs from the fixed text");
  if (/review/i.test(block) || /\b(Claude|Codex|Sol)\b/.test(block)) {
    problems.push("review wording or a product name");
  }
  return problems;
}

/** The distinct `devd <name>` / `devd card <sub>` names in backticked spans. */
function names(source: string, card: boolean): string[] {
  const re = card ? /`devd card ([a-z][a-z-]*)[^`]*`/g : /`devd ([a-z][a-z-]*)([^`]*)`/g;
  return [...new Set([...source.matchAll(re)].map((m) => m[1] ?? ""))];
}

function firstWords(usage: string, after: RegExp): string[] {
  const lines = usage.split("\n");
  const start = lines.findIndex((l) => after.test(l));
  return lines
    .slice(start + 1)
    .map((l) => /^ {2}([a-z][a-z-]*)\b/.exec(l)?.[1])
    .filter((w): w is string => w !== undefined);
}

async function run(args: readonly string[]) {
  let out = "";
  let err = "";
  const never = (what: string) => () => {
    throw new Error(`these calls never reach ${what}`);
  };
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: {},
    cwd: "/nowhere",
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
  };
  await main(args, deps);
  return { out, err };
}

/** Names in `source` that the CLI does not know. */
async function unknownCommands(source: string): Promise<string[]> {
  const help = await run(["--help"]);
  const card = await run(["card"]);
  const known = firstWords(help.out, /^commands:/);
  const knownSubs = firstWords(card.err, /^subcommands:/);
  return [
    ...names(source, false).filter((n) => !known.includes(n)),
    ...names(source, true).filter((n) => !knownSubs.includes(n)),
  ];
}

/** Whether a prompt carries a sentence only the release recipe holds. */
const leaks = (prompt: string) => prompt.includes("Ask once per version.");

describe("roles/release.md", () => {
  test("the TL prompt is tl.md, a blank line, release.md, a blank line, then autonomy.md; em and engineer carry none of the recipe", () => {
    const dir = tempDir();
    const tlPrompt = readFileSync(writeRolePrompt(dir, "tl"), "utf8");
    expect(tlPrompt.startsWith(tl)).toBe(true);
    const scan = read("tl-scan.md");
    expect(tlPrompt).toBe(
      `${tl}\n${scan}\n${release}\n${autonomy}\n${read("environment-recovery.md")}`,
    );
    expect(tlPrompt.slice(tl.length + 1 + scan.length)).toStartWith("\n## Releases");
    expect(tl.endsWith("\n")).toBe(true);
    for (const role of [writeRolePrompt(dir, "em"), writeRolePrompt(dir, "engineer")]) {
      const prompt = readFileSync(role, "utf8");
      expect(leaks(prompt)).toBe(false);
      expect(prompt).not.toContain("release <version> now?");
      expect(prompt).not.toContain("devd release run");
    }
  });

  test("holds every required phrase, and the checker names a dropped one", () => {
    expect(missingPhrases(release)).toEqual([]);
    expect(missingPhrases(release.replace("Its `reply_to` is the id of that ask.", ""))).toEqual([
      "reply_to",
    ]);
  });

  test("the fenced block is the fixed body, with only <version> replaced", () => {
    const block = fenced(release);
    expect(bodyProblems(block)).toEqual([]);
    expect(block).toBe(BODY);
    expect(block.replaceAll("<version>", "0.8.8")).toBe(BODY.replaceAll("<version>", "0.8.8"));
    expect(release.match(/```/g)?.length).toBe(2);
  });

  test.each(["release.md", "release-auto.md"])(
    "%s: generated preparation card passes the real deterministic spec checks",
    (name) => {
      const card = fenced(read(name)).replaceAll("<version>", "0.9.86");
      expect(withEnvironmentFindings("VERDICT: PASS", card, undefined)).toBe("VERDICT: PASS");
      const broken = `${card}\nC3 | kind: post-merge | tools: browser | assert: Check the plugin diff.`;
      expect(withEnvironmentFindings("VERDICT: PASS", broken, undefined)).toContain(
        "criterion 3 is tagged [post-merge] but needs network",
      );
    },
  );

  test("the body check fails an extra line, a changed tag and a removed criterion", () => {
    expect(bodyProblems(`${BODY}\nAlso do a review.`)).not.toEqual([]);
    expect(bodyProblems(`${BODY}\nAlso tidy the docs.`)).not.toEqual([]);
    expect(bodyProblems(BODY.replace("kind: pre-merge", "kind: post-deploy"))).not.toEqual([]);
    expect(bodyProblems(BODY.replace(/\nC2 .*$/, ""))).not.toEqual([]);
    expect(bodyProblems(`${BODY} Claude`)).not.toEqual([]);
  });

  test.each(["release.md", "release-auto.md"])(
    "%s: preparation is checkable before publication and the manager owns publication",
    (name) => {
      const text = read(name);
      const block = fenced(text);
      expect(block).toBe(BODY);
      expect(block).not.toContain("[post-deploy]");
      expect(block).not.toContain("[pre-merge]");
      expect(block).not.toContain("commit that is tagged");
      expect(block).toContain("Publication after merge belongs to the EM");
      expect(text).toContain("ordinary verify, review and release-script gates remain mandatory");
      expect(block).toContain("`plugin/.claude-plugin/plugin.json`");
      const after = text.slice(text.indexOf("```", text.indexOf("```") + 3) + 3);
      const line = after.split("\n").find((l) => l.includes("`scripts/release.sh <version>`"));
      expect(text).toContain(
        'devd ask em "Release <version> card <id> landed; publish the approved release"',
      );
      expect(text).toContain("After the release card merges, the TL runs");
      expect(text).toContain("exception to the exact done-exit command list");
      expect(read("em.md")).toContain("A TL handoff that an approved release card landed");
      expect(line).toBeDefined();
      expect(line).toMatch(/^[A-Za-z]/);
      expect(line).toContain(
        "the EM runs `scripts/release.sh <version>` in a clean clone at the current HEAD of origin/main, after `bun install --frozen-lockfile`",
      );
    },
  );

  test("every devd command and devd card subcommand it names exists", async () => {
    expect(await unknownCommands(release)).toEqual([]);
    expect(names(release, false).sort()).toEqual(
      ["ask", "card", "machine", "messages", "review", "sessions", "spawn"].sort(),
    );
    expect(await unknownCommands("`devd frob` and `devd card frob`")).toEqual(["frob", "frob"]);
  });

  test("holds no attribution or product names", () => {
    const tlPrompt = readFileSync(writeRolePrompt(tempDir(), "tl"), "utf8");
    for (const t of [release, tlPrompt]) {
      expect(t).not.toMatch(/Co-Authored-By|\bClaude\b|\bCodex\b|\bSol\b/);
    }
  });

  describe("mutations fail a named check", () => {
    test("dropping the reply_to condition", () => {
      const bad = release.replace(/- Its `reply_to`[^\n]*\n/, "");
      expect(missingPhrases(bad)).toEqual(["reply_to"]);
    });

    test('"starts with yes" becoming "is any answer"', () => {
      const bad = release.replace("starts with `yes` (case-insensitive)", "is any answer");
      expect(missingPhrases(bad)).toEqual(["starts_with_yes"]);
    });

    test("release.md appended to the engineer prompt", () => {
      const engineer = read("engineer.md");
      expect(leaks(engineer)).toBe(false);
      expect(leaks(`${engineer}\n${release}`)).toBe(true);
    });

    test("the exception covering any draft card", () => {
      const bad = release.replace(
        "It covers this one release card only.",
        "It covers any draft card.",
      );
      expect(missingPhrases(bad)).toEqual(["exception"]);
    });

    test("one extra instruction line in the body", () => {
      const bad = release.replace(
        "it changes no behavior.",
        "it changes no behavior.\nAlso delete the branch.",
      );
      expect(bodyProblems(fenced(bad))).not.toEqual([]);
    });
  });
});
