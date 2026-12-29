/**
 * The TL's role text is shipped text: every command it names must exist, and the rules devd
 * relies on must stay in it. The wording follows the role prompt standard; the duties are the
 * same as before the rewrite.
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

/** A file that a base without this change lacks reads as empty, so its tests fail by assertion. */
const readOrEmpty = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
const text = readFileSync(join(REPO_ROOT, "roles", "tl.md"), "utf8");
const scanText = readOrEmpty(join(REPO_ROOT, "roles", "tl-scan.md"));
const refText = readOrEmpty(join(REPO_ROOT, "roles", "tl-reference.md"));
const emText = readFileSync(join(REPO_ROOT, "roles", "em.md"), "utf8");
const squash = (s: string) => s.replace(/\s+/g, " ");
/** The prompt text of the TL, and the reference file, each on one line without backticks. */
const plain = squash(`${text}\n${scanText}`).replace(/`/g, "");
const refPlain = squash(refText).replace(/`/g, "");
const emPlain = squash(emText).replace(/`/g, "");
/** The role text and the on-demand reference doc: every command either one names must exist. */
const allText = `${text}\n${scanText}\n${refText}`;

/** The phrases of `phrases` that `source` lacks, so a failure names each one. */
const missing = (source: string, phrases: string[]): string[] =>
  phrases.filter((p) => !source.includes(p.replace(/`/g, "")));

/** The distinct command names in backticked `devd <name> ...` spans. */
function commandNames(source: string): string[] {
  return [...new Set([...source.matchAll(/`devd ([a-z][a-z-]*)([^`]*)`/g)].map((m) => m[1] ?? ""))];
}

/** The distinct `devd <group> <sub>` names in backticked spans. */
function subNames(source: string, group: string): string[] {
  const re = new RegExp(`\`devd ${group} ([a-z][a-z-]*)[^\`]*\``, "g");
  return [...new Set([...source.matchAll(re)].map((m) => m[1] ?? ""))];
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
  const code = await main(args, deps);
  return { code, out, err };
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

describe("the commands of the TL role texts", () => {
  test("every devd command they name exists, and the set is exact", async () => {
    const help = await run(["--help"]);
    const known = firstWords(help.out, /^commands:/);
    const names = commandNames(allText);
    expect(names.filter((n) => !known.includes(n))).toEqual([]);
    expect([...names].sort()).toEqual(
      [
        "ack",
        "answer",
        "ask",
        "card",
        "config",
        "done",
        "followup",
        "inbox",
        "messages",
        "metrics",
        "owner-need",
        "pane",
        "pmv",
        "resume",
        "review",
        "sessions",
        "ship",
        "source",
        "spawn",
        "stop",
        "tell",
        "tick",
        "verify",
      ].sort(),
    );
    expect(allText).not.toMatch(/`devd poll/);
    expect(commandNames("```devd frob```")).toEqual(["frob"]);
  });

  test("every devd card subcommand they name exists", async () => {
    const usage = await run(["card"]);
    const known = firstWords(usage.err, /^subcommands:/);
    const subs = subNames(allText, "card");
    expect([...subs].sort()).toEqual([
      "accept",
      "comment",
      "create",
      "edit",
      "list",
      "move",
      "next",
      "propose",
      "reject",
      "set-milestone",
      "show",
    ]);
    expect(subs.filter((s) => !known.includes(s))).toEqual([]);
  });

  test("every devd followup subcommand they name is add, list, drop or file", () => {
    for (const source of [allText, emText]) {
      const subs = subNames(source, "followup");
      expect(subs.length).toBeGreaterThan(0);
      expect(subs.filter((s) => !["add", "drop", "list", "file"].includes(s))).toEqual([]);
    }
  });

  test("every devd review spec call names the card", () => {
    for (const source of [allText, emText]) {
      const calls = [...source.matchAll(/`devd review spec[^`]*`/g)].map((m) => m[0]);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        if (call === "`devd review spec`" || call.startsWith("`devd review spec-decide")) continue;
        expect(call).toContain("--card");
      }
    }
  });
});

describe("roles/tl.md", () => {
  test("holds the required content", () => {
    expect(
      missing(plain, [
        "devd inbox",
        "devd ack",
        "devd card list --ready",
        "devd spawn engineer --card",
        "devd answer",
        "devd resume",
        "devd sessions",
        "Never run the poll command",
        "four per machine",
        "Never edit",
        "Never push, merge or open a pull request",
        "## Messages",
        'Ask with devd ask <to> "<question>"; only dependent work waits, so continue independent supervision, check devd inbox once and end your turn.',
        "Run devd inbox, then devd ack <id> before you act on each message.",
        "Skip a message id you have seen.",
        "Keep 3 to 4 cards ready.",
        "EM order via devd card next, then blockers of ready, running or release cards, then your own pick",
        'devd owner-need add <card> "<what>" --kind <kind> --resource <name>',
        "Treat a wake as a hint: run devd inbox and read every pending message.",
        "Read a blocked Engineer's reason from blocked_reason in devd sessions --json.",
        "Answer from the card text, then decisions.md",
        "Send a running Engineer answers.",
      ]),
    ).toEqual([]);
  });

  test("the headings come in order", () => {
    const headings = [
      "## Principles",
      "## Each time you start or are woken",
      "## Start an Engineer",
      "## Answer",
      "## Unattended loop",
      "## Messages",
      "## Hard limits",
      "## Examples",
    ].map((h) => text.indexOf(h));
    expect(headings.every((i) => i >= 0)).toBe(true);
    expect([...headings].sort((a, b) => a - b)).toEqual(headings);
  });

  test("holds no attribution or product names", () => {
    expect(text).not.toMatch(/Co-Authored-By|\bClaude\b|\bCodex\b|\bSol\b/);
  });

  test("the wake-up list: candidate checks, the migration wait and the closing inbox read", () => {
    expect(
      missing(plain, [
        "it has numbered acceptance criteria, has one goal (however large), every card it depends on is done, it belongs to this project and the EM has not told you to leave it.",
        "A card whose text you changed or wrote needs a passed devd review spec first.",
        "A card that adds a store migration waits while another such card is in_progress: comment not started: waits for the card that adds the migration before it once, and start it later. Decided topic: adds a store migration.",
        'For a candidate that you leave, run devd card comment <id> "not started: <the reason in one sentence>" --project <p> once, then go on.',
        "After independent work, run devd inbox once, handle new messages, then end your turn.",
      ]),
    ).toEqual([]);
    const order = [
      "1. Run `devd inbox`",
      "2. Run `devd sessions --json`",
      "3. Run `devd card list --ready",
      "4. For a candidate",
      "5. After independent work",
    ].map((h) => text.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("the exit-tell actions: relist, closeout, done tell, process gone, no reason", () => {
    expect(
      missing(plain, [
        "On an Engineer's exit tell (<card> ended (<how>)), run devd sessions --json, relist ready cards, start one Engineer per free slot, and post the closeout",
        'For done, run exactly these commands in order: devd sessions --json, devd card list --ready --project <p>, one devd card comment <id> "..." --closeout --project <p>.',
        "On ended with no reason a second time, ask the owner.",
        "On process gone (a session that ended with no reason), post only the closeout and send no devd tell eng: or devd ask.",
        "A wall-time exit tell needs nothing: devd tick resumes the Engineer once and tells you if it stops again.",
        "Never run devd resume for a session that ended with process gone or no reason, or devd ask on a done tell; post the closeout.",
      ]),
    ).toEqual([]);
  });

  test("the answer rules and the hard limits on the code host and the files", () => {
    expect(
      missing(plain, [
        "with an Engineer's ask run devd answer <msg-id> <text>, with other messages devd tell eng:<card> <text>",
        "A flag, exit tell or scan row for an Engineer with an open ask for its current block needs nothing more.",
        "apply the routine approved-work decisions in roles/tl-reference.md",
        'When a tell says an Engineer session has not read a message, run devd stop <session> --reason "<why>", then fill the slot with the next Todo card.',
        "On a wake that lists Engineers, check each, then act or devd ask em.",
        "Never edit, create or delete files in a repo or worktree, or run git but git log",
        "Never push, merge or open a pull request, or run devd ship, devd done or devd verify",
        "Never override a gate, a review or a spawn refusal",
        "Never move a card to done; devd does it once the post-merge check passes, except through an override command (Overrides section) or a phase-mismatch close (reference).",
        "Never write a tracker key or install a tool; release as the Releases section says.",
        "Never infer success from tail, grep or empty output",
        "Rewrite your handoff at each milestone in handoff/<session name, ':' as '-'>.md in the devd home, and read it first after a compact.",
      ]),
    ).toEqual([]);
    expect(
      missing(plain, [
        "On exit 1 for a limit (one Engineer per card, four per machine), go on to the next step.",
      ]),
    ).toEqual([]);
  });

  test("the missing-login and Tests-first starts name their commands in the reference", () => {
    expect(
      missing(refPlain, [
        "On a missing-login refusal of a spawn, run devd config set machines.<name>.engineers false, and true once login passes.",
        "Start a Tests-first: yes card with devd spawn engineer --card <id> --project <p> --tester; when it is idle and git log there shows a test commit, run devd spawn engineer --card <id> --project <p>.",
      ]),
    ).toEqual([]);
  });
});

describe("roles/tl-scan.md", () => {
  test("has one row for each line devd tick sends, with the exact first cell", () => {
    const cells = [
      "`<card> is blocked: <reason>`",
      "`<card> is at the review cap limit: <reason>`",
      "`<card> ended again after a resume (<how>)`",
      "`<card> is unreachable on <machine> for 3 ticks: <error>`",
      "`<card> landed with no closeout; post it with devd card comment ...`",
      "`machine sync to <version> failed 3 times: <detail>`",
      "`em is down`",
      "`<card> has been <state> with no Engineer and no landing for 6 h`",
      '`<project> milestone is stuck: "<milestone>" ...`',
      "`<project> has idle work: <head> (<reason>: <record>; clears when <condition>); blocks <cards>`",
      "`<card> cannot proceed and devd cannot check why: <record>`",
    ];
    for (const c of cells) expect(scanText).toContain(`| ${c} |`);
  });
});

describe("the tl-reference.md file", () => {
  test("holds the duty of each moved rule", () => {
    expect(
      missing(refPlain, [
        "A message pmv <card> means the landed card failed its 3rd verifier round",
        "no 4th round starts until you act",
        'rewrite the card text and its check, then devd pmv reopen --card <card> --reason "<what changed>"',
        "devd pmv waive --card <card> --criterion <n> --reason",
        "and for no [unit] or [pre-merge] criterion",
        "When an owner or project order forbids waivers, fix the finding with a scope decision",
        "For each follow-up tell, run devd card list --project <p>",
        'devd followup drop <followup-id> --reason "covered by <covering-card-id>"',
        "When a tell names an Engineer as quiet, stuck, waiting or hung, run devd pane <session>",
        "The stuck-recovery budget is one such resume per card",
        "groom the first Backlog card in print order before you write any draft",
        "at most 4 reviews of one card, then follow the spec-cap rule",
        "Take the first that fits: split when the card has two goals; owner when a finding is a question about the goal; waive for one finding",
        "devd review spec-decide <card> --choice <c> --reason",
        "look for work that is not yet a card",
        "On a ready-low message from the tick, spec-review the named cards in print order",
        'devd card set-milestone <id> "<later milestone>" --project <p>',
        "(6) Run devd answer <msg-id> <text> last, naming the D-id",
        "devd card accept <proposal>",
        "devd source show <path> --project <p>",
        "devd card next --clear",
        "run devd review raise-cap <card>; on success run devd resume eng:<card> --message",
        "Anything an Engineer may do, a TL may do, and anything a TL may do, the EM may do",
        'devd ask em "BLOCKED: <what is missing>; needed by <command>; fix: <file and variable name, or grant>"',
        "Decide a design choice whose effect stays inside one card or one file set yourself",
        "pick the smallest sufficient fix of the general cause",
        "get the underlying diagnostic: its exit status and the line that is the actual error",
        "--tier <low|mid|high> --tier-reason",
        "Make at most two safe recovery attempts per incident",
        "a who: owner line blocks Ready until the owner answers",
        'devd tell eng:CARD "What another execution will establish" --incident INCIDENT --evidence EVIDENCE',
        "A CANNOT_JUDGE report arrives as a pmv <card> message",
      ]),
    ).toEqual([]);
  });

  test("a cap-limit line, a dispute ask and a blocked cap-reached each name their own handler", () => {
    expect(
      missing(refPlain, [
        "For the line <card> is at the review cap limit, the tick raises the cap no more.",
        "For a review dispute ask from an Engineer, run devd review raise-cap <card> when the card is at its current review cap and below the hard cap",
        "at the hard cap with the finding unresolved, ask the EM",
        "a blocked review failure at cap-reached, which the tick step raise-cap handles",
      ]),
    ).toEqual([]);
    expect(
      missing(plain, [
        "(cap-reached, rebase-cap-reached): devd tick raises that cap, resumes the Engineer and sends the cap-limit line at the limit",
      ]),
    ).toEqual([]);
  });
});

describe("the prompt and the reference file as written for a session", () => {
  test("writeRolePrompt leaves tl-reference.md equal to the repo file", () => {
    const dir = tempDir();
    writeRolePrompt(dir, "tl");
    expect(refText.length).toBeGreaterThan(0);
    expect(readFileSync(join(dir, "tl-reference.md"), "utf8")).toBe(refText);
  });

  test("every line of tl.md that names tl-reference.md says to read it", () => {
    const lines = text.split("\n").filter((l) => l.includes("tl-reference.md"));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines)
      expect(l).toMatch(
        /read roles\/tl-reference\.md|apply the routine approved-work decisions in roles\/tl-reference\.md|For eligible choices read roles\/tl-reference\.md/,
      );
  });

  test("tl.md is at most 9300 characters", () => {
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(9300);
  });

  test("the em text holds no spec-cap rule: the notice carries it", () => {
    expect(emPlain).not.toContain("spec review reached its");
  });
});
