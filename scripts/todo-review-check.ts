// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/plugin: a check script reads the tracker file itself.
/**
 * Real run of the review of a Todo card that has no review.
 *
 * usage: bun scripts/todo-review-check.ts --out DIR [--installed] [--base REV]
 *
 * Makes a scratch home with a file tracker, a real git repository and `tick.auto_spawn` false.
 * The real CLI makes one card with a valid text and moves it to Todo. Real `devd tick` passes
 * then start the text review with the real model; this script makes no review call. The event
 * list must hold a pick of the card with the source "todo", the card must have a passed review
 * and stay in Todo. The base commit (--base, default: the parent of the commit that added this
 * script) runs the same steps for 3 passes and must pick nothing. At most 2 model reviews.
 *
 * --installed: the head steps with the installed `devd`, which must hold the head commit.
 *
 * The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1. A wrong call exits 2.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/todo-review-check.ts --out DIR [--installed] [--base REV]");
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

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf8", timeout: 120_000 });

const PROJECT = "todo-review";
const CARD = [
  "## Goal",
  "",
  '`greet(name)` in `greet.js` returns `Hello!` for the empty name `""` and keeps `Hello, <name>!` for any other string.',
  "",
  "## Why",
  "",
  '`greet("")` returns `Hello, !` today, which reads as a bug in the first line a new user sees.',
  "",
  "## Open decisions",
  "",
  "none",
  "",
  "## Where the code is",
  "",
  '* `greet.js`: the module. It already exports `greet`; edit that export, add no second one. Only `""` counts as empty; other inputs keep today\'s result.',
  "",
  "## Acceptance criteria",
  "",
  "C1 | kind: pre-merge | repo: todo-review | run: `node -e \"const g = require('./greet.js').greet; console.log(g('Ann'), '|', g(''), '|', g(undefined))\"` | assert: The real node process prints `Hello, Ann! | Hello! | Hello, undefined!` and exits 0. On the base commit it prints `Hello, Ann! | Hello, ! | Hello, undefined!`.",
  "",
  "## Not in this card",
  "",
  "* A change of any file other than `greet.js`.",
  "* A change of how `greet` treats `undefined`, `null` or a name of spaces.",
  "",
].join("\n");

type Run = { status: number; text: string };
type World = { run: (args: string[], timeoutMs?: number) => Run; tracker: string };

/** A scratch home, a git repository with an origin, a file tracker and one config; `devd` is the command. */
function world(name: string, devd: string[]): World {
  const scratch = join(out, name);
  const home = join(scratch, "home");
  const dh = join(home, ".devd");
  const repo = join(scratch, "repo");
  const origin = join(scratch, "origin.git");
  const tracker = join(scratch, "tracker.json");
  mkdirSync(dh, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(scratch, "init", "--bare", "-b", "main", origin);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "check@example.invalid");
  git(repo, "config", "user.name", "check");
  writeFileSync(join(repo, "greet.js"), 'exports.greet = (name) => "Hello, " + name + "!";\n');
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Add greet");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-u", "origin", "main");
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
      ].map(([k, n, type]) => ({ id: `state-${k}`, name: n, type })),
      projects: [{ id: "project-1", name: PROJECT }],
      milestones: {},
      cards: [],
    }),
  );
  writeFileSync(
    join(dh, "config.json"),
    JSON.stringify({
      connections: {
        main: {
          kind: "file",
          file: tracker,
          states: {
            backlog: "Backlog",
            todo: "Todo",
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
            canceled: "Canceled",
          },
        },
      },
      projects: {
        [PROJECT]: {
          repo,
          connection: "main",
          teams: ["T"],
          owns: { projects: ["project-1"] },
          tick: { auto_spawn: false },
        },
      },
      // Floor 0: the Backlog pick is off, so only the Todo pick can start the review.
      tick: { auto_spawn: false, ready_floor: 0 },
      claude_model: "claude-sonnet-5-5",
    }),
  );
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    // HOME stays: the real model call needs the login of this machine. DEVD_HOME holds all devd state.
    DEVD_HOME: dh,
    TZ: "UTC",
  };
  const run = (args: string[], timeoutMs = 120_000): Run => {
    const [cmd, ...pre] = devd;
    const r = spawnSync(cmd ?? "devd", [...pre, ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
    });
    return { status: r.status ?? 1, text: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
  };
  writeFileSync(join(scratch, "card.md"), CARD);
  return { run, tracker };
}

type Ev = { kind: string; payload: Record<string, unknown> };
/** The events of one kind. A failed read or a reply that is not JSON is a failure of the run. */
const eventsOf = (w: World, kind: string): Ev[] => {
  const r = w.run(["events", "--kind", kind, "--since", "240m", "--json"]);
  if (r.status !== 0) throw new Error(`devd events --kind ${kind} exit ${r.status}: ${r.text}`);
  return JSON.parse(r.text) as Ev[];
};
const rawCard = (w: World): { id: string; state: string; description?: string } | undefined =>
  (JSON.parse(readFileSync(w.tracker, "utf8")).cards as { id: string; state: string }[])[0];
const cardOf = rawCard;

/** Makes the card and moves it to Todo with the real CLI. Returns its id. */
function makeCard(w: World, dir: string): string {
  const made = w.run([
    "card",
    "create",
    'greet("") returns Hello!',
    "--project",
    PROJECT,
    "--type",
    "feature",
    "--priority",
    "medium",
    "--body-file",
    join(dir, "card.md"),
  ]);
  check(made.status === 0, `card create exits 0: ${made.text.split("\n")[0]}`);
  const id = made.text.split(/\s+/)[0] ?? "";
  const moved = w.run(["card", "move", id, "ready", "--project", PROJECT]);
  check(moved.status === 0, `card move exits 0: ${moved.text.split("\n")[0]}`);
  return id;
}

const picksOf = (w: World, id: string): string[] =>
  eventsOf(w, "groom.step")
    .filter((e) => e.payload.step === "pick" && String(e.payload.card).endsWith(id))
    .map((e) => String(e.payload.source));

const sleep = (ms: number): void => void Bun.sleepSync(ms);

// The head steps.
const devd: string[] = installed ? ["devd"] : [process.execPath, join(here, "src/cli/main.ts")];
if (installed) {
  const probe = spawnSync("devd", ["--version"], { encoding: "utf8" });
  const version = (probe.stdout ?? "").trim().split(/\s+/)[0] ?? "";
  const head = git(here, "rev-parse", "HEAD").stdout.trim();
  git(here, "fetch", "--tags", "--quiet", "origin");
  const holds =
    version !== "" &&
    git(here, "merge-base", "--is-ancestor", head, `refs/tags/v${version}`).status === 0;
  check(holds, `the installed devd ${version || "(unreadable)"} holds the head commit ${head}`);
}
const head = world("head", devd);
const headDir = join(out, "head");
const headId = makeCard(head, headDir);
const startedAt = Date.now();
let passes = 0;
let passed = false;
while (Date.now() - startedAt < 12 * 60_000 && passes < 40) {
  const r = head.run(["tick"], 300_000);
  passes += 1;
  if (r.status !== 0) {
    say(`tick pass ${passes} exit ${r.status}: ${r.text.split("\n")[0]}`);
    if (r.status === 2) break;
  }
  const reviews = eventsOf(head, "groom.step").filter((e) => e.payload.step === "review");
  if (reviews.some((e) => e.payload.verdict === "PASS") || reviews.length >= 2) break;
  if (eventsOf(head, "groom.state")[0]?.payload.status === "closed") break;
  sleep(15_000);
}
say(`head: ${passes} tick passes`);
const sources = picksOf(head, headId);
check(
  sources.includes("todo"),
  `the event list holds a pick of the card with the source todo: [${sources}]`,
);
const reviews = eventsOf(head, "groom.step").filter((e) => e.payload.step === "review");
const currentSha = createHash("sha256")
  .update(String(rawCard(head)?.description ?? ""))
  .digest("hex");
passed = reviews.some((e) => e.payload.verdict === "PASS" && e.payload.sha === currentSha);
check(
  passed,
  `the card has a passed review of its current text: [${reviews.map((e) => e.payload.verdict)}]`,
);
check(reviews.length <= 2, `at most 2 model reviews (found ${reviews.length})`);
const spend = eventsOf(head, "groom.state").reduce(
  (m, e) => Math.max(m, Number(e.payload.cost_usd ?? 0)),
  0,
);
check(spend <= 1, `the groom cost is at most USD 1 (USD ${spend.toFixed(4)})`);
check(cardOf(head)?.state === "Todo", `the card stage is Todo: ${cardOf(head)?.state}`);

// The base steps: no pick after 3 passes.
if (!installed) {
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "-1",
    "--",
    "scripts/todo-review-check.ts",
  );
  const base =
    flag("--base") ?? (added.stdout.trim() === "" ? "origin/main" : `${added.stdout.trim()}^`);
  const tree = join(out, "base-src");
  git(here, "worktree", "prune");
  const made = git(here, "worktree", "add", "--detach", tree, base);
  check(made.status === 0, `a worktree of the base ${base}: ${made.stderr.trim().split("\n")[0]}`);
  if (made.status === 0) {
    symlinkSync(join(here, "node_modules"), join(tree, "node_modules"));
    const old = world("base", [process.execPath, join(tree, "src/cli/main.ts")]);
    const oldId = makeCard(old, join(out, "base"));
    for (let i = 0; i < 3; i++) {
      const t = old.run(["tick"], 300_000);
      check(t.status === 0, `base tick pass ${i + 1} exits 0 (exit ${t.status})`);
    }
    const found = picksOf(old, oldId);
    check(found.length === 0, `the base commit makes no pick of the card in 3 passes: [${found}]`);
    git(here, "worktree", "remove", "--force", tree);
  }
}
finish();
