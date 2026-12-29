/** The EM and TL role texts say who decides a card-local design choice, and what still goes to the lead. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const HEADING = "## Card-local design choices";
const EXCEPTIONS = [
  "goals",
  "money",
  "credentials",
  "deleting data",
  "a change of a standing decision",
];

/** The text under the heading, up to the next `## ` heading. */
function sectionOf(text: string): string {
  // The TL reference holds the rule as one bullet of its routine decisions, with its reason.
  const bullet = text
    .split("\n")
    .find((l) => l.startsWith("- Decide a design choice whose effect"));
  if (bullet !== undefined) return bullet.slice(2);
  const after = text.split(`\n${HEADING}\n`)[1];
  return (after ?? "").split("\n## ")[0]?.trim() ?? "";
}

function sentencesOf(section: string): string[] {
  return section.split(/(?<=\.)\s+/).filter((s) => s !== "");
}

/** Sentences that give the lead, or the EM unasked, the choice, or take it from the TL. */
const CONTRADICTION = [
  /\bask(?:s|ed)? the lead\b/i,
  /\bthe lead (?:or the EM )?decides\b/i,
  /\bthe EM (?:decides|decide|may decide)\b(?! it only when asked\b)/i,
  /\bthe TL (?:must not|may not|does not|never) decide/i,
];

/** The problems in a section; an empty list means it holds the rule. */
function problems(section: string): string[] {
  const out: string[] = [];
  const sentences = sentencesOf(section);
  const ruleAt = sentences.findIndex(
    (s) =>
      /one card or one file set/.test(s) &&
      ((/decided by the TL or the EM/.test(s) &&
        /the TL decides it by default/.test(s) &&
        /the EM decides it only when asked by anyone/.test(s)) ||
        (/\byourself\b/.test(s) && /the EM decides it only when asked\b/.test(s))) &&
      s.includes("`devd card comment`") &&
      /no lead ask/.test(s),
  );
  if (ruleAt < 0) out.push("no one sentence holds the rule");
  const next = sentences[ruleAt + 1] ?? "";
  if (
    ruleAt < 0 ||
    !EXCEPTIONS.every((e) => next.includes(e)) ||
    !/^Ask the lead only for /.test(next)
  ) {
    out.push("the sentence after the rule lacks the lead exceptions");
  }
  sentences.forEach((s, i) => {
    const kept = ruleAt >= 0 && (i === ruleAt || i === ruleAt + 1);
    // The exceptions sentence is the one place that may tell the reader to ask the lead.
    const rules = kept ? CONTRADICTION.slice(1) : CONTRADICTION;
    if (rules.some((re) => re.test(s))) out.push(`contradicting sentence: ${s}`);
  });
  return out;
}

const RULE =
  "A design choice whose effect stays inside one card or one file set is decided by the TL or the EM: the TL decides it by default, the EM decides it only when asked by anyone, the decider writes the reason with `devd card comment`, and no lead ask is sent.";
const UP =
  "Ask the lead only for goals, money, credentials, deleting data, or a change of a standing decision.";

describe("card-local design choices", () => {
  for (const file of ["roles/em.md", "roles/tl-reference.md"]) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    test(`${file} has the heading`, () => {
      // The TL reference holds the rule as a bullet, found by its first words.
      if (file.includes("tl-")) expect(text).toContain("\n- Decide a design choice whose effect");
      else expect(text).toContain(`\n${HEADING}\n`);
    });
    const phrases = file.includes("tl-")
      ? ["yourself", "devd card comment", "no lead ask"]
      : ["decided by the TL or the EM", "devd card comment", "no lead ask"];
    for (const phrase of phrases) {
      test(`${file} says "${phrase}"`, () => {
        expect(text).toContain(phrase);
      });
    }
    test(`${file} section holds the rule and the exceptions in order`, () => {
      expect(problems(sectionOf(text))).toEqual([]);
    });
  }
});

describe("the section checks", () => {
  test("a compliant section has no problems", () => {
    expect(problems(`${RULE} ${UP}`)).toEqual([]);
  });

  const cuts: Array<[string, string]> = [
    ["the boundary", "stays inside one card or one file set"],
    ["the TL default", "the TL decides it by default"],
    ["the EM only when asked", "the EM decides it only when asked by anyone"],
    ["the card comment", "`devd card comment`"],
    ["no lead ask", "no lead ask"],
  ];
  for (const [name, cut] of cuts) {
    test(`fails without ${name}`, () => {
      expect(problems(`${RULE.replace(cut, "x")} ${UP}`)).not.toEqual([]);
    });
  }
  for (const item of EXCEPTIONS) {
    test(`fails without the exception "${item}"`, () => {
      expect(problems(`${RULE} ${UP.replace(item, "x")}`)).not.toEqual([]);
    });
  }
  test("fails when the rule is split over two sentences", () => {
    const split = RULE.replace(", and no lead ask", ". No lead ask");
    expect(problems(`${split} ${UP}`)).not.toEqual([]);
  });
  test("fails when the exceptions come before the rule", () => {
    expect(problems(`${UP} ${RULE}`)).not.toEqual([]);
  });

  const contradictions = [
    "Ask the lead about a card-local choice when in doubt.",
    "The lead decides a card-local choice.",
    "The EM decides it unasked.",
    "The TL must not decide it.",
  ];
  test("fails when the exceptions sentence also gives the EM an unasked decision", () => {
    expect(problems(`${RULE} ${UP.replace(".", ", and the EM decides it unasked.")}`)).not.toEqual(
      [],
    );
  });
  test("fails when the exceptions sentence gives the EM a named card-local decision", () => {
    const bad = UP.replace(".", ", and the EM decides every card-local design choice on its own.");
    expect(problems(`${RULE} ${bad}`)).not.toEqual([]);
  });
  test("fails when a TL clause, not the EM clause, carries only-when-asked", () => {
    const bad = UP.replace(
      ".",
      ", and the EM decides it unasked while the TL decides it only when asked by anyone.",
    );
    expect(problems(`${RULE} ${bad}`)).not.toEqual([]);
  });
  test("fails when the rule sentence says the lead decides", () => {
    expect(
      problems(
        `${RULE.replace("no lead ask is sent", "no lead ask is sent, but the lead decides")} ${UP}`,
      ),
    ).not.toEqual([]);
  });
  for (const bad of contradictions) {
    test(`fails when a compliant section is followed by "${bad}"`, () => {
      expect(problems(`${RULE} ${UP} ${bad}`)).not.toEqual([]);
    });
  }
});

describe("card-local design choices in the session role files", () => {
  for (const file of ["em.md", "tl-reference.md"]) {
    test(`${file} as written for a session holds the rule`, () => {
      const dir = join(tempDir(), "roles");
      writeRolePrompt(dir, "em");
      writeRolePrompt(dir, "tl");
      const text = readFileSync(join(dir, file), "utf8");
      expect(problems(sectionOf(text))).toEqual([]);
    });
  }
});
