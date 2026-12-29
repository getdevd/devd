/**
 * The EM's role text is shipped text: its four rules stay as written, in order, in their
 * own section, and every command it names exists.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { writeRolePrompt } from "../../../src/sessions/roles.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { tempDir } from "../../helpers/tmp.ts";

const text = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8");
const flat = (source: string) => source.replace(/\s+/g, " ");

const BULLETS = [
  '- Keep one TL per configured project: check `devd sessions` first, start a missing one with `devd spawn tl --project <p>`, and stop one whose project has no ready or running card for a full day with `devd stop tl:<p> --reason "no ready or running card for a day"`. Why: a second TL splits the cards, and an idle TL holds a slot.',
  "- The owner's standing decisions are in the file `decisions.md` in the devd home directory, and devd prints those for your role (the shared ones and those with `scope em`) at each start, resume and compaction; read the file again before you answer any TL question. Why: a decision settles a question, and it can change between prints.",
  '- Send a status report when the owner asks for one. On a `digest:` message, send its block unchanged with `devd tell owner "<digest>" --class SUMMARY --kind digest`. Why: an unasked report wakes the owner.',
  "- In the owner's quiet hours devd holds your messages to the owner until the quiet hours end; when all work has stopped and you are unable to fix it, send the message with `--class URGENT` so that devd sends it at once. Why: only a full stop justifies breaking quiet hours.",
];

/** The distinct command names in backticked `devd <name> ...` spans. */
function commandNames(source: string): string[] {
  return [...new Set([...source.matchAll(/`devd ([a-z][a-z-]*)([^`]*)`/g)].map((m) => m[1] ?? ""))];
}

/** How many times `part` occurs in `whole`. */
function count(whole: string, part: string): number {
  return whole.split(part).length - 1;
}

/** The problems with a role text: a bullet missing, repeated, out of order or out of place. */
function problems(source: string): string[] {
  const f = flat(source);
  const found = BULLETS.flatMap((b, i) =>
    count(f, b) === 1 ? [] : [`bullet ${i + 1} occurs ${count(f, b)} times`],
  );
  if (found.length > 0) return found;
  const starts = BULLETS.map((b) => f.indexOf(b));
  const lastEnd = (starts.at(-1) ?? 0) + (BULLETS.at(-1)?.length ?? 0);
  const heading = f.indexOf("## What you do");
  const messages = f.indexOf("## Messages");
  const checks: [boolean, string][] = [
    [starts.every((p, i) => i === 0 || (starts[i - 1] ?? 0) < p), "the bullets are out of order"],
    [heading >= 0 && heading < (starts[0] ?? -1), "a bullet is before the section heading"],
    [lastEnd < messages, "a bullet is not before ## Messages"],
  ];
  return checks.filter(([ok]) => !ok).map(([, why]) => why);
}

/** The first word of each indented line after a heading line such as `commands:`. */
function firstWords(usage: string, after: RegExp): string[] {
  const lines = usage.split("\n");
  const start = lines.findIndex((l) => after.test(l));
  return lines
    .slice(start + 1)
    .map((l) => /^ {2}([a-z][a-z-]*)\b/.exec(l)?.[1])
    .filter((w): w is string => w !== undefined);
}

async function helpCommands(): Promise<string[]> {
  let out = "";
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
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
  };
  await main(["--help"], deps);
  return firstWords(out, /^commands:/);
}

const D7 =
  "- In the owner's quiet hours devd holds your messages to the owner until the quiet hours end; when all work has stopped and you are unable to fix it, send the message with `--class URGENT` so that devd sends it at once. Why: only a full stop justifies breaking quiet hours.";

describe("the quiet hours bullet", () => {
  test("roles/em.md has exactly one line equal to it, right after the status bullet", () => {
    const lines = text.split("\n");
    expect(lines.filter((l) => l === D7)).toHaveLength(1);
    const at = lines.indexOf(D7);
    expect(lines[at - 1]?.startsWith("- Send a status report when")).toBe(true);
  });

  test("the EM role text of roles.ts holds it once", () => {
    const dir = tempDir();
    const prompt = readFileSync(writeRolePrompt(dir, "em"), "utf8");
    expect(prompt.split(D7).length - 1).toBe(1);
  });
});

const D8 =
  "- Each time you start, run `devd timezone propose`; when it prints `set:`, you are done, else ask the owner to confirm the proposal, or for their city when it has none. Before a lookup, tell the owner that it sends this machine's address to [ipapi.co](<http://ipapi.co>), and run `devd timezone propose --lookup` after the owner agrees; run `devd config set em.timezone <zone>` after the owner says yes to that zone. Why: quiet hours need the zone, and the owner decides what leaves the machine.";

describe("the time zone bullet", () => {
  test("roles/em.md has exactly one line equal to it", () => {
    expect(text.split("\n").filter((l) => l === D8)).toHaveLength(1);
  });
});

describe("roles/em.md", () => {
  test("holds the four bullets once each, in order, in the section before ## Messages", () => {
    expect(problems(text)).toEqual([]);
  });

  test("the section sits before ## Messages", () => {
    const f = flat(text);
    const heading = f.indexOf("## What you do");
    expect(heading).toBeGreaterThanOrEqual(0);
    expect(heading).toBeLessThan(f.indexOf("## Messages"));
    expect(count(f, "## What you do")).toBe(1);
  });

  test("deleting a bullet fails the check", () => {
    for (const bullet of BULLETS) {
      const mutated = text.replace(bullet, "");
      expect(mutated).not.toBe(text);
      expect(problems(mutated)).not.toEqual([]);
    }
  });

  test("swapping two bullets fails the check", () => {
    const [a, b] = [BULLETS[0] ?? "", BULLETS[1] ?? ""];
    const mutated = text.replace(a, "@@A@@").replace(b, a).replace("@@A@@", b);
    expect(mutated).not.toBe(text);
    expect(problems(mutated)).not.toEqual([]);
  });

  test("moving the section after ## Messages fails the check", () => {
    const start = text.indexOf("## What you do");
    const end = text.indexOf("## Messages");
    const section = text.slice(start, end);
    const mutated = `${text.slice(0, start)}${text.slice(end).trimEnd()}\n\n${section}`;
    expect(mutated).not.toBe(text);
    expect(problems(mutated)).not.toEqual([]);
  });

  test("every devd command it names is a command the router knows", async () => {
    const known = await helpCommands();
    expect(known.length).toBeGreaterThan(0);
    const names = commandNames(text);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => !known.includes(n))).toEqual([]);
  });

  test("a command that is not real fails the command check", async () => {
    const known = await helpCommands();
    const mutated = text.replace("`devd stop tl:<p>", "`devd steer tl:<p>");
    expect(mutated).not.toBe(text);
    expect(commandNames(mutated).filter((n) => !known.includes(n))).toEqual(["steer"]);
  });
});

/** The one line of the role text that holds `part`; fails when none or several do. */
function lineWith(source: string, part: string): string {
  const lines = source.split("\n").filter((l) => l.includes(part));
  expect(lines).toHaveLength(1);
  return lines[0] ?? "";
}

/** Each rule: the key that finds its line and the phrases that line must hold. */
const RULES: [string, string, string[]][] = [
  ["follow-up", "follow-up", ["`devd followup file", "`devd followup drop", "covered by"]],
  [
    "down",
    "is down",
    [
      "ended with no reason a second time",
      "resumed automatically",
      "`devd resume tl:",
      "`devd spawn tl --project",
      "`devd tell owner",
      "once per TL outage",
      "it lasts until `tl:<p>` runs again",
    ],
  ],
  [
    "spec",
    "needs a spec review",
    ["did not pass", "`devd tell owner", "since a tell is not an ask"],
  ],
  ["release", "A release question", ["a standing decision", "devd answer <msg-id>"]],
  [
    "ask",
    "A TL ask:",
    [
      "spending money",
      "deleting data",
      "changing a decision",
      '`devd ask owner "<question>"`',
      '`devd answer <msg-id> "<text>"`',
      'run `devd answer <msg-id> "<your decision>"`',
      "name the decision you used",
      "Every ask ends with a `devd answer`",
    ],
  ],
  [
    "start",
    "At each start",
    ["ready or In Progress card", "your own idle stop", "`devd sessions --json --cached`"],
  ],
];

describe("roles/em.md message rules", () => {
  for (const [name, key, phrases] of RULES) {
    test(`the ${name} line holds its action`, () => {
      const line = lineWith(text, key);
      for (const p of phrases) expect(line).toContain(p);
    });

    test(`removing the ${name} line fails the check`, () => {
      const line = lineWith(text, key);
      const mutated = text.replace(`${line}\n`, "");
      expect(mutated).not.toBe(text);
      expect(mutated.split("\n").filter((l) => l.includes(key))).toHaveLength(0);
    });
  }

  test("the line with refuses is the outage line", () => {
    expect(lineWith(text, "refuses")).toBe(lineWith(text, "is down"));
  });

  test("it names no Engineer spawn and no forbidden name", () => {
    expect(text).not.toContain("devd spawn engineer");
    expect(text).not.toMatch(/Co-Authored-By|\bClaude\b(?! app)|\bCodex\b|\bSol\b/);
  });
});

describe("context and compaction section", () => {
  for (const role of ["em", "tl"]) {
    test(`${role}.md has the section and names no PreCompact hook`, () => {
      const t = readFileSync(join(REPO_ROOT, "roles", `${role}.md`), "utf8");
      // The TL holds the handoff rule as a bullet of its Messages section.
      if (role === "tl") expect(t).toContain("Rewrite your handoff at each milestone in `handoff/");
      else expect(t).toContain("## Context and compaction");
      expect(t).not.toContain("PreCompact");
    });
  }
});

const OWNER_CHAT =
  '- A message from the owner is a chat turn: decide whether it is an answer to one of your open asks, an order, a question or plain talk, act on it as that, and answer the owner with `devd tell owner "<text>" --kind owner-finding` in the voice of the Who you are section. Why: a question read as an order starts unasked work.';

describe("roles/em.md owner chat rule", () => {
  test("the owner chat bullet is in the file once, after the locked bullets and before ## Messages", () => {
    const lines = text.split("\n");
    expect(lines.filter((l) => l === OWNER_CHAT)).toHaveLength(1);
    const at = lines.indexOf(OWNER_CHAT);
    const fifth = lines.indexOf(BULLETS[2] ?? "");
    expect(fifth).toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(fifth);
    expect(at).toBeLessThan(lines.indexOf("## Messages"));
  });

  test("the status bullet is an exact line, the quiet hours bullet right after it", () => {
    const lines = text.split("\n");
    const status = BULLETS[2] ?? "";
    const quiet = BULLETS[3] ?? "";
    expect(lines.filter((l) => l === status)).toHaveLength(1);
    expect(lines.filter((l) => l === quiet)).toHaveLength(1);
    expect(lines.indexOf(quiet)).toBe(lines.indexOf(status) + 1);
  });
});

describe("roles/em.md holds no rule for a message that carries its own steps", () => {
  test("the digest, the reminder, the card notice, the stuck milestone, the spec-cap and the unreachable notice", () => {
    for (const gone of [
      "A `digest:` message:",
      "owner-reminder:",
      "spent today",
      "A tick notice about a card at level",
      "milestone is stuck",
      "spec review reached its",
      "spec-decide",
      "is unreachable on",
      "devd session rehome eng:",
    ])
      expect(text).not.toContain(gone);
  });
});

test("the BLOCKED rule of the EM role text names --card", () => {
  const rule = text
    .split("\n")
    .find((l) => l.startsWith("- When a `BLOCKED` message holds up a card"));
  expect(rule ?? "no BLOCKED card rule").toContain("--card");
});
