// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/plugin: a check script reads the README file itself.
/**
 * Real run of the first card: the commands of the README make a card in a file tracker.
 *
 * usage: bun scripts/first-card-check.ts --out DIR [--installed] [--base REV]
 *
 * Makes a scratch home with a file tracker and one project. It takes the `devd card create` and
 * `devd card move` lines out of the README section "Your first task", fills in the sample names,
 * and runs them with the CLI of this checkout. The tracker file must then hold one new card with
 * the title of the command, in the state Todo. The README of the base commit (--base, default: the
 * parent of the commit that added this script) must hold no such command; the report says so.
 *
 * --installed: the same steps with the installed `devd`. Its release tag must hold the head commit
 * of this checkout, and its `--help` must name `create` on the `card` line.
 *
 * The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1. A wrong call exits 2.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/first-card-check.ts --out DIR [--installed] [--base REV]");
  process.exit(2);
}
const out = resolve(outArg);
const installed = argv.includes("--installed");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
let failures = 0;
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};
const finish = (): never => {
  say(failures === 0 ? "RESULT: PASS" : "RESULT: FAIL");
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(failures === 0 ? 0 : 1);
};

const git = (...args: string[]) =>
  spawnSync("git", args, { cwd: here, encoding: "utf8", timeout: 60_000 });

/** The commands of the section "Your first task" that start with `devd card <sub>`. */
function commandsOf(readme: string, sub: string): string[] {
  const start = readme.indexOf("\n## Your first task");
  if (start < 0) return [];
  const rest = readme.slice(start + 1);
  const next = rest.indexOf("\n## ", 1);
  const section = next < 0 ? rest : rest.slice(0, next);
  return section.split("\n").filter((l) => l.startsWith(`devd card ${sub} `));
}

/** Splits a command line into words; a double-quoted run is one word. */
function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? "");
}

const PROJECT = "first-card";
const STATE_NAMES = {
  backlog: "Backlog",
  todo: "Todo",
  ready: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};

// A base run: the README of the base commit holds no command that makes a card.
if (!installed) {
  const added = git(
    "log",
    "--diff-filter=A",
    "--format=%H",
    "-1",
    "--",
    "scripts/first-card-check.ts",
  );
  const base = flag("--base") ?? `${added.stdout.trim()}^`;
  const old = git("show", `${base}:README.md`);
  if (old.status !== 0) {
    check(false, `cannot read README.md of ${base}`);
  } else {
    const n = commandsOf(old.stdout, "create").length + commandsOf(old.stdout, "move").length;
    check(n === 0, `README of ${base} holds no devd card create or move command (found ${n})`);
  }
}

const scratch = join(out, "scratch");
const home = join(scratch, "home");
const dh = join(home, ".devd");
const tracker = join(scratch, "tracker.json");
mkdirSync(dh, { recursive: true });
mkdirSync(join(scratch, "repo"), { recursive: true });
writeFileSync(
  tracker,
  JSON.stringify({
    id_prefix: "T",
    next_number: 1,
    states: [
      ["backlog", "Backlog", "backlog"],
      ["todo", "Todo", "unstarted"],
      ["in_progress", "In Progress", "started"],
      ["in_review", "In Review", "started"],
      ["done", "Done", "completed"],
      ["canceled", "Canceled", "canceled"],
    ].map(([k, name, type]) => ({ id: `state-${k}`, name, type })),
    projects: [{ id: "project-1", name: PROJECT }],
    milestones: {},
    cards: [],
  }),
);
writeFileSync(
  join(dh, "config.json"),
  JSON.stringify({
    connections: { main: { kind: "file", file: tracker, states: STATE_NAMES } },
    projects: {
      [PROJECT]: {
        repo: join(scratch, "repo"),
        connection: "main",
        teams: ["T"],
        owns: { projects: ["project-1"] },
      },
    },
  }),
);
const cardFile = join(scratch, "card.md");
writeFileSync(
  cardFile,
  "## Goal\n\nSay hello.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works.\n",
);

const devd: string[] = installed ? ["devd"] : [process.execPath, join(here, "src/cli/main.ts")];
const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  DEVD_HOME: dh,
  TZ: "UTC",
  LANG: "C.UTF-8",
};
const run = (args: string[]) => {
  const [cmd, ...pre] = devd;
  const r = spawnSync(cmd ?? "devd", [...pre, ...args], {
    cwd: scratch,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  return { status: r.status ?? 1, text: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};

if (installed) {
  // The installed binary must hold the head commit of this checkout: its release tag has it.
  const version = run(["--version"]).text.split(/\s+/)[0] ?? "";
  const head = git("rev-parse", "HEAD").stdout.trim();
  git("fetch", "--tags", "--quiet", "origin");
  const holds =
    version !== "" &&
    git("merge-base", "--is-ancestor", head, `refs/tags/v${version}`).status === 0;
  check(holds, `the installed devd ${version || "(unreadable)"} holds the head commit ${head}`);
}

const help = run(["--help"]);
const cardLine = help.text.split("\n").find((l) => l.includes("card list|show|move|comment")) ?? "";
check(/\|create\b/.test(cardLine), `devd --help names create on its card line: ${cardLine.trim()}`);

const readme = readFileSync(join(here, "README.md"), "utf8");
const create = commandsOf(readme, "create")[0];
const move = commandsOf(readme, "move")[0];
check(create !== undefined, "README holds a devd card create command in Your first task");
check(move !== undefined, "README holds a devd card move command in Your first task");
if (create === undefined || move === undefined) finish();

const fill = (word: string, id: string): string =>
  word.replace("<name>", PROJECT).replace("<card-id>", id).replace("card.md", cardFile);
const title = words(create ?? "")[3] ?? "";
const made = run(
  words(create ?? "")
    .slice(1)
    .map((w) => fill(w, "")),
);
say(`create exit ${made.status}: ${made.text.split("\n")[0]}`);
check(made.status === 0, "the create command exits 0");
const id = made.text.split(/\s+/)[0] ?? "";
const moved = run(
  words(move ?? "")
    .slice(1)
    .map((w) => fill(w, id)),
);
say(`move exit ${moved.status}: ${moved.text.split("\n")[0]}`);
check(moved.status === 0, "the move command exits 0");

const cards: { title: string; state: string }[] = JSON.parse(readFileSync(tracker, "utf8")).cards;
check(cards.length === 1, `the tracker file holds one card (found ${cards.length})`);
check(cards[0]?.title === title, `the card has the title of the command: ${cards[0]?.title}`);
check(cards[0]?.state === "Todo", `the card is in the state Todo: ${cards[0]?.state}`);
finish();
