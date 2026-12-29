/**
 * The "Proceed without asking" section is shipped text appended to the TL, EM and Engineer
 * prompts. Its two lists are closed, so each is pinned here item by item. Each checker is a
 * function of text, so a mutated scratch copy can be shown to fail a named check.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { VERIFIER_PROMPT, writeRolePrompt } from "../../../src/sessions/roles.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

function read(name: string): string {
  return readFileSync(join(REPO_ROOT, "roles", name), "utf8");
}
// A base without the file fails by assertion, not by a read error. No other read is masked.
const autonomy = existsSync(join(REPO_ROOT, "roles", "autonomy.md")) ? read("autonomy.md") : "";
const KAI =
  "Your name is Kai. Use they/them for yourself. Write like a calm, direct colleague in a chat app. Use plain words and short sentences. Add no tags, and no card ids unless the owner asks for one.";
const HEADING = "## Proceed without asking";
const flatten = (s: string) => s.replace(/\s+/g, " ");
const count = (whole: string, part: string) => whole.split(part).length - 1;
/** Whether a prompt carries the section. */
const carries = (prompt: string) => prompt.includes(HEADING);

const RULE_9 =
  "Record a deferred step, an unrelated bug, or a failure of devd or its tools with devd followup add --card <card> <text> as soon as you meet it. Then go on with your card.";

const RULE_10 =
  "Move a card to another milestone with devd card set-milestone. It is a card edit: do not ask the owner.";

/** The fourteen pre-approved items: the roles each names and a key phrase of its text. */
const PRE: readonly { roles: string; phrase: string }[] = [
  {
    roles: "tl, em",
    phrase: "Write or revise a card's text, then run `devd review spec` on it.",
  },
  {
    roles: "tl, em, engineer",
    phrase:
      "Run a review or a check: `devd review`, `devd verify`, `devd pmv`, `devd review spec`.",
  },
  {
    roles: "engineer",
    phrase: "Fix a failing check or a review finding in the card's own worktree.",
  },
  {
    roles: "engineer",
    phrase:
      "Rebase the card branch on the default branch and resolve conflicts inside the card's scope.",
  },
  {
    roles: "tl, em",
    phrase: "Retry `devd spawn` once after a failure that is not a limit refusal.",
  },
  { roles: "tl, em", phrase: "File a card in the backlog with `devd card create`." },
  { roles: "tl, em", phrase: "Post a closeout or status comment with `devd card comment`." },
  { roles: "tl, em", phrase: "Tell a child to continue: `devd resume` or `devd tell eng:<card>`." },
  { roles: "tl, em, engineer", phrase: RULE_9 },
  { roles: "tl, em", phrase: RULE_10 },
  {
    roles: "engineer",
    phrase:
      "Change a test file path that `lint/test-tiers.ts` rejects to the nearest path it accepts.",
  },
  {
    roles: "engineer",
    phrase: "when the named file does not exist and that section names exactly one file that fits",
  },
  {
    roles: "engineer",
    phrase: "Rewrite a numbered-list form that the criteria parser rejects into one it accepts.",
  },
  {
    roles: "em",
    phrase: "Make a reversible edit to an untracked local config file that enables a check",
  },
];

/** The six steps that still go to the parent, by key phrase. */
const ASK: readonly string[] = [
  "Spend.",
  "Infra or credentials.",
  "Deleting data.",
  "A change of scope.",
  "A release:",
  "Landing or continuing past a failed gate or review.",
];

/** Sentences the section must hold, each by name. */
const PHRASES: Record<string, string> = {
  do_it: "Do it. Do not ask first.",
  one_line: "Report it in one line inside the next message you already send",
  no_report_message: "Never send a message only to report a pre-approved step",
  no_override:
    "No item lets you skip, bypass or override a gate or a review (`devd verify`, `devd review`, `devd ship`, `devd pmv`).",
  no_cap: "No item raises a review cap beyond what the role text already allows.",
  no_check_change:
    "No item lets you change a test, a budget or a threshold only to make a check pass.",
  no_weaker: "No item lets you add a waiver, a gate skip or a weaker check.",
  test_update_allowed:
    "One change to a test or a fixture is allowed: an update that the accepted behavior of the card directly requires",
  no_ask_first: "its coverage. Do not ask first. Name each such change",
  keeps_coverage: "The criterion must keep its meaning and its coverage.",
  names_in_closeout: 'Name each such change in the closeout under "Decided alone".',
  still_gated:
    "The change still goes through `devd verify`, `devd review` and the full gate: it skips none of them.",
  fix_code: '"Fix a failing check" means fix the code, not the check.',
  limit_refusal: "A limit refusal (one Engineer per card, four per machine) is never retried.",
  no_draft_ready:
    "No item lets you run `devd card move` to make a draft ready: a draft needs a passed `devd review spec` first.",
  release_exception:
    "The one exception is the release card, after the owner's recorded yes or as the Releases section says, as the release recipe says.",
  not_listed: "Anything on neither list is not pre-approved. It follows the role text as before.",
};

/** The lines of the `###` section whose title starts with `title`. */
function section(text: string, title: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`### ${title}`));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("#"));
  return end < 0 ? rest : rest.slice(0, end);
}

/** Every list entry of a section: a numbered or a bulleted line, whatever its format. */
function entries(lines: string[]): string[] {
  return lines.filter((l) => /^\s*(\d+[.)]|[-*+])\s/.test(l));
}

/** The pre-approved items: `N. [roles] text`. An entry in any other format has roles `?`. */
function preItems(text: string): { roles: string; body: string }[] {
  return entries(section(text, "Pre-approved")).map((l) => {
    const m = /^\d+\. \[([^\]]*)\] (.*)$/.exec(l);
    return { roles: m?.[1] ?? "?", body: m?.[2] ?? l };
  });
}

/** The ask-list items: `- text`. An entry in any other format keeps its marker. */
function askItems(text: string): string[] {
  return entries(section(text, "Still go to the parent")).map((l) =>
    l.startsWith("- ") ? l.slice(2) : l,
  );
}

/** What is wrong with a copy of the section, as short names. */
function problems(text: string): string[] {
  const out: string[] = [];
  if (count(text, HEADING) !== 1) out.push("heading");
  const pre = preItems(text);
  if (pre.length !== PRE.length) out.push("pre-count");
  PRE.forEach((want, i) => {
    const got = pre[i];
    if (!got?.body.includes(want.phrase)) out.push(`pre-${i + 1}-text`);
    if (got?.roles !== want.roles) out.push(`pre-${i + 1}-roles`);
  });
  const ask = askItems(text);
  if (ask.length !== ASK.length) out.push("ask-count");
  ASK.forEach((want, i) => {
    if (!ask[i]?.startsWith(want)) out.push(`ask-${want.replace(/[^a-z]+/gi, "-")}`);
  });
  const flat = flatten(text);
  for (const [key, phrase] of Object.entries(PHRASES)) {
    if (!flat.includes(phrase)) out.push(key);
  }
  return out;
}

/** The distinct `devd <name>` / `devd card <sub>` names in backticked spans. */
function names(source: string, card: boolean): string[] {
  const re = card ? /`devd card ([a-z][a-z-]*)[^`]*`/g : /`devd ([a-z][a-z-]*)([^`]*)`/g;
  // Rule 9 names its command in plain text, so a command followed by `add --card` counts too.
  const plain = card ? [] : [...source.matchAll(/\bdevd ([a-z][a-z-]*) add --card\b/g)];
  return [...new Set([...source.matchAll(re), ...plain].map((m) => m[1] ?? ""))];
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

type SessionRole = "em" | "tl" | "engineer";
const ROLES: readonly SessionRole[] = ["tl", "em", "engineer"];

/** The text of a role's prompt: the role file, any part the role has, a blank line, the section. */
function prompt(role: SessionRole): string {
  return readFileSync(writeRolePrompt(join(tempDir(), "roles"), role), "utf8");
}

describe("roles/autonomy.md in the role prompts", () => {
  /** The whole prompt each role must get: its parts, each followed by a blank line, then the section. */
  const EXPECTED: Record<SessionRole, string> = {
    em: `${read("em.md")}\n## Who you are\n\n${KAI}\n\n${autonomy}\n${read("environment-recovery.md")}`,
    engineer: `${read("engineer.md")}\n${autonomy}`,
    tl: `${read("tl.md")}\n${read("tl-scan.md")}\n${read("release.md")}\n${autonomy}\n${read("environment-recovery.md")}`,
  };
  for (const role of ROLES) {
    test(`${role}: the prompt is the role text, a blank line, then the section once`, () => {
      const text = prompt(role);
      expect(autonomy).not.toBe("");
      expect(text).toBe(EXPECTED[role]);
      expect(text.startsWith(read(`${role}.md`))).toBe(true);
      expect(text).toContain(`\n\n${autonomy}`);
      expect(count(text, HEADING)).toBe(1);
      expect(autonomy.startsWith(`${HEADING}\n`)).toBe(true);
    });
  }

  test("the verifier prompt does not carry the section", () => {
    expect(carries(VERIFIER_PROMPT)).toBe(false);
    expect(carries(read("verifier.md"))).toBe(false);
  });
});

describe("roles/autonomy.md text", () => {
  test("holds nothing the checker finds wrong", () => {
    expect(problems(autonomy)).toEqual([]);
  });

  test("the pre-approved list is exactly the fourteen items, with their role tags", () => {
    const items = preItems(autonomy);
    expect(items.map((i) => i.roles)).toEqual(PRE.map((p) => p.roles));
    expect(items.length).toBe(14);
    for (const [i, want] of PRE.entries()) expect(items[i]?.body).toContain(want.phrase);
  });

  test("rule 9 is the one follow-up rule, once, on its own line", () => {
    expect(autonomy.split("\n")[18]).toBe(`9. [tl, em, engineer] ${RULE_9}`);
    expect(count(autonomy, RULE_9)).toBe(1);
  });

  test("rule 10 is the milestone rule, once, right after rule 9", () => {
    expect(autonomy.split("\n")[19]).toBe(`10. [tl, em] ${RULE_10}`);
    expect(count(autonomy, RULE_10)).toBe(1);
  });

  test("the ask list is exactly the six items", () => {
    const items = askItems(autonomy);
    expect(items.length).toBe(6);
    for (const [i, want] of ASK.entries()) expect(items[i]?.startsWith(want)).toBe(true);
  });

  test("states the rule, the no-override statement and the limit-refusal line", () => {
    const flat = flatten(autonomy);
    for (const key of ["do_it", "one_line", "no_report_message", "no_override", "limit_refusal"]) {
      expect(flat).toContain(PHRASES[key] ?? "missing");
    }
  });

  test("every devd command and devd card subcommand it names exists", async () => {
    expect(await unknownCommands(autonomy)).toEqual([]);
    expect(names(autonomy, false).sort()).toEqual(
      [
        "ask",
        "card",
        "done",
        "followup",
        "pmv",
        "resume",
        "review",
        "ship",
        "spawn",
        "stop",
        "stuck",
        "tell",
        "verify",
      ].sort(),
    );
    expect(names(autonomy, true).sort()).toEqual(["comment", "create", "move"]);
    expect(await unknownCommands("`devd frob` and `devd card frob`")).toEqual(["frob", "frob"]);
  });

  test("no item for the engineer names devd card, devd tell or devd resume", () => {
    const engineer = preItems(autonomy).filter((i) => i.roles.split(", ").includes("engineer"));
    expect(engineer.length).toBe(7);
    for (const item of engineer) expect(item.body).not.toMatch(/devd (card|tell|resume)/);
  });

  test("holds no attribution or product names", () => {
    expect(autonomy).not.toMatch(/Co-Authored-By|\bClaude\b|\bCodex\b|\bSol\b/);
    expect(autonomy).not.toMatch(/\b[A-Z]{2,}-\d+\b/);
  });

  test("engineer.md names no devd card command but the closeout comment", () => {
    expect(
      read("engineer.md")
        .replaceAll("`devd card comment <card>", "")
        .replaceAll("`devd card propose <card>", ""),
    ).not.toContain("devd card");
  });
});

describe("mutations of a scratch copy fail a named check", () => {
  test("removing release from the ask list", () => {
    const bad = autonomy.replace(/- A release:[^\n]*\n/, "");
    expect(problems(bad)).toContain("ask-count");
    expect(problems(bad)).toContain("ask-A-release-");
  });

  test("moving spend from the ask list to the pre-approved list", () => {
    const bad = autonomy
      .replace("- Spend.\n", "")
      .replace("\n\n### Still go", "\n10. [tl, em] Spend.\n\n### Still go");
    const found = problems(bad);
    expect(found).toContain("pre-count");
    expect(found).toContain("ask-count");
  });

  test("adding a tenth bullet to either list", () => {
    const pre = autonomy.replace("\n\n### Still go", "\n10. [tl, em] Do anything.\n\n### Still go");
    expect(problems(pre)).toEqual(["pre-count"]);
    const ask = autonomy.replace("- Spend.\n", "- Spend.\n- Anything else.\n");
    expect(problems(ask)).toContain("ask-count");
  });

  test("an entry in the wrong format still counts as a bullet", () => {
    const untagged = autonomy.replace("\n\n### Still go", "\n10. Do anything.\n\n### Still go");
    expect(problems(untagged)).toContain("pre-count");
    const unordered = autonomy.replace(
      "\n\n### Still go",
      "\n- [tl, em] Do anything.\n\n### Still go",
    );
    expect(problems(unordered)).toContain("pre-count");
    const numbered = autonomy.replace("- Spend.\n", "- Spend.\n7. Anything else.\n");
    expect(problems(numbered)).toContain("ask-count");
  });

  test("deleting the no-override statement", () => {
    const bad = autonomy.replace(/No item lets you skip, bypass[^\n]*\n/, "");
    expect(problems(bad)).toContain("no_override");
    expect(problems(autonomy.replace("`devd pmv`).", "`devd verify`)."))).toContain("no_override");
  });

  test("dropping the test-update allowance or any of its limits", () => {
    for (const key of [
      "test_update_allowed",
      "no_ask_first",
      "keeps_coverage",
      "names_in_closeout",
      "still_gated",
    ]) {
      const phrase = PHRASES[key] ?? "missing";
      // The ask-first phrase overlaps its neighbours, so cut only the sentence itself.
      const bad = autonomy.replace(
        phrase,
        key === "no_ask_first" ? phrase.replace(" Do not ask first.", "") : "",
      );
      expect(problems(autonomy)).not.toContain(key);
      expect(problems(bad)).toContain(key);
    }
  });

  test("weakening the ban on a test change, a waiver or a gate skip", () => {
    const ban = autonomy.replace(PHRASES.no_check_change ?? "missing", "");
    expect(problems(ban)).toEqual(["no_check_change"]);
    expect(
      problems(autonomy.replace("a waiver, a gate skip or a weaker check", "a waiver")),
    ).toEqual(["no_weaker"]);
  });

  test("appending the section to the verifier prompt", () => {
    expect(carries(VERIFIER_PROMPT)).toBe(false);
    expect(carries(`${VERIFIER_PROMPT}\n${autonomy}`)).toBe(true);
  });

  test("letting item 5 retry a limit refusal", () => {
    const bad = autonomy.replace(
      "A limit refusal (one Engineer per card, four per machine) is never retried.",
      "A limit refusal (one Engineer per card, four per machine) is retried too.",
    );
    expect(problems(bad)).toEqual(["limit_refusal"]);
  });

  test("dropping a role tag", () => {
    const bad = autonomy.replace("6. [tl, em] File", "6. [tl] File");
    expect(problems(bad)).toEqual(["pre-6-roles"]);
    const noEngineer = autonomy.replace("4. [engineer]", "4. []");
    expect(problems(noEngineer)).toEqual(["pre-4-roles"]);
  });

  test("dropping the ban on moving a draft to ready, or its release exception", () => {
    const noBan = autonomy.replace(/No item lets you run `devd card move`[^\n]*\n/, "");
    expect(problems(noBan)).toEqual(["no_draft_ready", "release_exception"]);
    const noException = autonomy.replace("The one exception is the release card", "Any card");
    expect(problems(noException)).toEqual(["release_exception"]);
  });

  test("a test or fixture change needs a Decided entry that names it", () => {
    const flat = flatten(autonomy);
    const allow =
      "One test or fixture change is allowed when the accepted behavior of the card directly requires it and the card's Decided section names it.";
    expect(flat).toContain(allow);
    expect(flat).toContain('Name each such change in the closeout under "Decided alone".');
    expect(flat).toContain("The criterion must keep its meaning and its coverage.");
    expect(flat.indexOf(allow)).toBeGreaterThan(flat.indexOf(PHRASES.no_check_change ?? "?"));
    expect(problems(autonomy.replace(allow, ""))).toEqual([]);
    expect(flatten(autonomy.replace(allow, ""))).not.toContain("Decided section names it");
  });

  test("the ban on changing a test, a budget or a threshold to pass a check stays", () => {
    expect(flatten(autonomy)).toContain(
      "No item lets you change a test, a budget or a threshold only to make a check pass.",
    );
    const weak = autonomy.replace("No item lets you change a test", "An item may change a test");
    expect(problems(weak)).toEqual(["no_check_change"]);
  });

  test("a second copy of the heading", () => {
    expect(problems(`${autonomy}\n${autonomy}`)).toContain("heading");
  });
});
