// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/plugin: a check script reads the tracker file itself.
/**
 * Real run: `devd card list` says how many cards wait in the Backlog.
 *
 * usage: bun scripts/card-list-backlog-check.ts --out DIR [--installed]
 *
 * Makes a scratch home with a file tracker. The real CLI makes two cards and runs `devd card
 * list`: the output gives the number 2 and `devd card list --backlog`. After one card moves to
 * Todo, the output shows that card and the number 1. No model is called.
 *
 * --installed: the same steps with the installed `devd`. Its release tag must hold the head commit
 * of this checkout; the report names its version.
 *
 * The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1. A wrong call exits 2.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/card-list-backlog-check.ts --out DIR [--installed]");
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

const PROJECT = "backlog-line";
const STATE_NAMES = {
  backlog: "Backlog",
  todo: "Todo",
  ready: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};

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
  const version = run(["--version"]).text.split(/\s+/)[0] ?? "";
  const head = git("rev-parse", "HEAD").stdout.trim();
  git("fetch", "--tags", "--quiet", "origin");
  const holds =
    version !== "" &&
    git("merge-base", "--is-ancestor", head, `refs/tags/v${version}`).status === 0;
  say(`installed devd version: ${version || "(unreadable)"}`);
  check(holds, `the installed devd ${version || "(unreadable)"} holds the head commit ${head}`);
}

const ids: string[] = [];
for (const title of ["First card", "Second card"]) {
  const made = run([
    "card",
    "create",
    title,
    "--project",
    PROJECT,
    "--type",
    "feature",
    "--priority",
    "medium",
    "--body-file",
    cardFile,
  ]);
  check(made.status === 0, `create "${title}" exits 0: ${made.text.split("\n")[0]}`);
  ids.push(made.text.split(/\s+/)[0] ?? "");
}

const before = run(["card", "list", "--project", PROJECT]);
say(`list exit ${before.status}: ${before.text}`);
check(before.status === 0, "the list exits 0");
check(
  before.text
    .split("\n")
    .some((l) => /\b2 cards wait\b/.test(l) && l.includes("devd card list --backlog")),
  "the list gives the number 2 and devd card list --backlog on one line",
);

const moved = run(["card", "move", ids[0] ?? "", "ready", "--project", PROJECT]);
check(moved.status === 0, `the move exits 0: ${moved.text.split("\n")[0]}`);
const after = run(["card", "list", "--project", PROJECT]);
say(`list exit ${after.status}: ${after.text}`);
check(after.text.includes(ids[0] ?? "?"), "the list shows the card that moved to Todo");
check(
  after.text.split("\n").some((l) => /\b1\b/.test(l) && l.includes("devd card list --backlog")),
  "the list gives the number 1 and devd card list --backlog",
);
finish();
