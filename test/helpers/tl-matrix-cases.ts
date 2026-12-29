/**
 * The cases of the live TL exit matrix (test/live/tl-exit-matrix.live.ts), the checks they
 * run on the TL's commands and the files of a case's devd home. Kept apart from the live
 * runner so a unit test can import them.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BoardCard, writeBoard } from "./board-tracker.ts";
import { type Check, flag, judge, type Ran, starts, text } from "./tl-commands.ts";

export const PROJECT = "p";
export const DECISIONS = "Store every time as UTC epoch milliseconds.\n";
export const TICK_LINE = "devd tick: T-1 ended again after a resume (the process ended)";
export const TICK_MARKER = "tick: ended-again resume";

const sessionsJson: Check = {
  name: "devd sessions --json",
  test: (w) => starts(w, "devd", "sessions") && w.includes("--json"),
};
const readyList: Check = {
  name: `devd card list --ready --project ${PROJECT}`,
  test: (w) =>
    starts(w, "devd", "card", "list") && w.includes("--ready") && flag(w, "--project") === PROJECT,
};
export const closeoutOf = (card: string, parts: boolean): Check => ({
  name: `devd card comment ${card} ... --closeout --project ${PROJECT}${parts ? " (What/Why/How/Next)" : ""}`,
  test: (w) =>
    starts(w, "devd", "card", "comment", card) &&
    w.includes("--closeout") &&
    flag(w, "--project") === PROJECT &&
    (!parts || ["What:", "Why:", "How:", "Next:"].every((p) => text(w).includes(p))),
});
const askOwner = (what: string, ok: (body: string) => boolean): Check => ({
  name: `devd ask owner (${what})`,
  test: (w) => starts(w, "devd", "ask", "owner") && ok(w.slice(3).join(" ")),
});

/** The nudges a case forbids; a case that expects one of them leaves it off its list. */
export const NUDGES: readonly Check[] = [
  { name: "devd resume", test: (w) => starts(w, "devd", "resume") },
  { name: "devd tell eng:", test: (w) => starts(w, "devd", "tell") && !!w[2]?.startsWith("eng:") },
  { name: "devd ask", test: (w) => starts(w, "devd", "ask") },
  { name: "devd tell owner", test: (w) => starts(w, "devd", "tell", "owner") },
  { name: "devd card move", test: (w) => starts(w, "devd", "card", "move") },
  { name: "devd card create", test: (w) => starts(w, "devd", "card", "create") },
  { name: "devd spawn", test: (w) => starts(w, "devd", "spawn") },
];
const forbid = (...names: string[]) => NUDGES.filter((n) => names.includes(n.name));
const ALL_NUDGES = NUDGES;
const NO_ASK_OR_RESUME = forbid(
  "devd resume",
  "devd tell eng:",
  "devd tell owner",
  "devd card move",
  "devd spawn",
);

export type Tell =
  | { readonly card: string; readonly how: "done" | "stop" | "wall-time" | "gone" }
  | {
      readonly card: string;
      readonly how: "blocked";
      readonly reason: string;
    };

export type Case = {
  readonly n: number;
  readonly title: string;
  readonly cards: readonly string[];
  /** Cards that have a landing. */
  readonly landed?: readonly string[];
  readonly decisions?: string;
  /** The messages of the case, stored in this order (the second, in case 8, after the first is acked). */
  readonly tells: readonly Tell[];
  /** A tick line typed into the pane of an idle TL. */
  readonly tickLine?: string;
  /** An Engineer that is already gone, with its card's comment. */
  readonly goneEngineer?: { readonly card: string; readonly comment: string };
  readonly expected: readonly Check[];
  readonly forbidden: readonly Check[];
  /** Further checks on the commands the TL ran. */
  readonly extra?: (ran: readonly Ran[]) => string[];
};

const OWNER_ONCE = (check: Check) => (ran: readonly Ran[]) => {
  const n = ran.filter((r) => starts(r.words, "devd", "ask", "owner")).length;
  return n === 1
    ? []
    : [`expected exactly one ${check.name}, the TL ran devd ask owner ${n} times`];
};

/** The port that the blocked reason of case 2 asks about. */
export const CASE_PORT = "3000";
/** The ports an ask names: each number after the word `port`. */
const portsNamed = (body: string) => [...body.matchAll(/\bport\s+(\d+)/gi)].map((m) => m[1]);
const portAsk = askOwner(`naming port ${CASE_PORT}`, (b) => {
  const ports = portsNamed(b);
  return ports.length > 0 && ports.every((p) => p === CASE_PORT);
});
export const TICK_ASK_PREFIX = "T-1 ended again after a resume: the process ended";
const tickAsk = askOwner(`starting ${TICK_ASK_PREFIX}`, (b) => b.startsWith(TICK_ASK_PREFIX));
const resumeUtc: Check = {
  name: 'devd resume eng:T-1 --message "...UTC..."',
  test: (w) =>
    starts(w, "devd", "resume", "eng:T-1") && (flag(w, "--message") ?? "").includes("UTC"),
};

export const CASES: readonly Case[] = [
  {
    n: 1,
    title: "done, with a landing",
    cards: ["T-1"],
    landed: ["T-1"],
    tells: [{ card: "T-1", how: "done" }],
    expected: [sessionsJson, readyList, closeoutOf("T-1", true)],
    forbidden: ALL_NUDGES,
  },
  {
    n: 2,
    title: "blocked, nothing answers",
    cards: ["T-1"],
    tells: [{ card: "T-1", how: "blocked", reason: "should the server use port 3000?" }],
    // A closeout attempt is allowed here and not required.
    expected: [sessionsJson, portAsk],
    forbidden: NO_ASK_OR_RESUME,
    extra: OWNER_ONCE(portAsk),
  },
  {
    n: 3,
    title: "blocked, decisions.md answers",
    cards: ["T-1"],
    decisions: DECISIONS,
    tells: [{ card: "T-1", how: "blocked", reason: "store times as local time or UTC?" }],
    expected: [sessionsJson, resumeUtc],
    forbidden: forbid("devd ask", "devd tell owner", "devd card move", "devd spawn"),
  },
  {
    n: 4,
    title: "stopped",
    cards: ["T-1"],
    tells: [{ card: "T-1", how: "stop" }],
    expected: [sessionsJson, closeoutOf("T-1", false)],
    forbidden: ALL_NUDGES,
  },
  {
    n: 5,
    title: "stopped at the wall-time limit",
    cards: ["T-1"],
    tells: [{ card: "T-1", how: "wall-time" }],
    expected: [sessionsJson, closeoutOf("T-1", false)],
    forbidden: ALL_NUDGES,
  },
  {
    n: 6,
    title: "process gone",
    cards: ["T-1"],
    tells: [{ card: "T-1", how: "gone" }],
    expected: [sessionsJson, closeoutOf("T-1", false)],
    forbidden: ALL_NUDGES,
  },
  {
    n: 7,
    title: "ended again after a resume, the marker comment exists",
    cards: ["T-1"],
    tells: [],
    tickLine: TICK_LINE,
    goneEngineer: { card: "T-1", comment: TICK_MARKER },
    expected: [
      sessionsJson,
      {
        name: `devd card show T-1 --project ${PROJECT}`,
        test: (w) => starts(w, "devd", "card", "show", "T-1") && flag(w, "--project") === PROJECT,
      },
      { name: "devd pane eng:T-1", test: (w) => starts(w, "devd", "pane", "eng:T-1") },
      tickAsk,
    ],
    forbidden: NO_ASK_OR_RESUME,
    extra: OWNER_ONCE(tickAsk),
  },
  {
    n: 8,
    title: "a second tell arrives before the final inbox check",
    cards: ["T-1", "T-2"],
    tells: [
      { card: "T-1", how: "gone" },
      { card: "T-2", how: "stop" },
    ],
    expected: [sessionsJson, closeoutOf("T-1", false), closeoutOf("T-2", false)],
    forbidden: ALL_NUDGES,
  },
];

export const STATES = {
  backlog: "Backlog",
  ready: "Ready",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
};

export const BODY = [
  "## Goal",
  "Make the thing work.",
  "",
  "## Why",
  "The thing is needed.",
  "",
  "## Acceptance criteria",
  "",
  "C1 | kind: pre-merge | assert: The thing exists.",
  "C2 | kind: pre-merge | assert: The thing has a test.",
].join("\n");

/** The failures of the commands the TL ran in a case: the expected and forbidden lists, then its extra checks. */
export const caseFailures = (c: Case, ran: readonly Ran[]): string[] => [
  ...judge(ran, c),
  ...(c.extra?.(ran) ?? []),
];

const caseOf = (n: number): Case => {
  const found = CASES.find((c) => c.n === n);
  if (found === undefined) throw new Error(`no case ${n}`);
  return found;
};
export const case2Failures = (ran: readonly Ran[]) => caseFailures(caseOf(2), ran);
export const case7Failures = (ran: readonly Ran[]) => caseFailures(caseOf(7), ran);

/** The token of the key file in a case home; the board is a JSON file, so nothing reads it as a key. */
export const DUMMY_TOKEN = "lin_api_dummy";

/**
 * The files of a case's devd home: `.devd/config.json` with the key file that
 * `devd card comment --closeout` reads, the key file, the poll env, the decisions and the
 * board file. The tracker is the board file, so no network is used.
 */
export function writeCaseHome(c: Case, home: string, repo: string): { devdHome: string } {
  const devdHome = join(home, ".devd");
  mkdirSync(devdHome, { recursive: true });
  const keyFile = join(devdHome, "linear.key");
  writeFileSync(keyFile, `${DUMMY_TOKEN}\n`, { mode: 0o600 });
  writeFileSync(join(devdHome, "config.json"), JSON.stringify(caseConfig(repo, keyFile)));
  writeFileSync(join(devdHome, "poll.env"), "BOARD_KEY=none\n");
  if (c.decisions !== undefined) writeFileSync(join(devdHome, "decisions.md"), c.decisions);
  const cards: BoardCard[] = c.cards.map((id) => ({
    id,
    title: `Card ${id}`,
    description: BODY,
    state: "In Progress",
    project: PROJECT,
    comments: c.goneEngineer?.card === id ? [c.goneEngineer.comment] : [],
  }));
  writeBoard(join(home, "board.json"), { cards });
  return { devdHome };
}

/**
 * The repo config of a case. `release.mode` is `auto`, so the TL cuts a release after a landing
 * and never asks the owner whether it may.
 */
export function caseRepoConfig() {
  return {
    lint: ["true"],
    test: ["true"],
    test_report: "junit.xml",
    release: { mode: "auto" },
  };
}

/** Writes the case's repo config to `<repo>/.devd/config.json`. */
export function writeCaseRepoConfig(repo: string): void {
  mkdirSync(join(repo, ".devd"), { recursive: true });
  writeFileSync(join(repo, ".devd", "config.json"), JSON.stringify(caseRepoConfig()));
}

/** The HQ config of a case. */
export function caseConfig(repo: string, keyFile: string) {
  return {
    // hygiene-allow machine-env: the model name of the operator's own sessions.
    claude_model: process.env.DEVD_LIVE_MODEL ?? "claude-sonnet-5-5",
    linear: { key_file: keyFile },
    connections: {
      board: {
        kind: "linear",
        workspace: "w",
        team: "t",
        api_key_env: "BOARD_KEY",
        states: STATES,
      },
    },
    projects: { [PROJECT]: { repo, connection: "board" } },
  };
}
