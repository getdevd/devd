// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/plugin: a check script reads the tracker file itself.
// biome-ignore-all lint/style/noRestrictedGlobals: the deadline of a child process needs a real timer.
/**
 * Real run: the two README commands put a plain card in Todo.
 *
 * usage: bun scripts/readme-card-check.ts --out DIR [--installed]
 *
 * Makes a scratch devd home with a file tracker, a git repository and `tick.auto_spawn` false.
 * `devd card create` makes a card from a goal and plain numbered criteria. `devd card move <id>
 * ready` follows, with no other step. Both must exit 0 and the card must be in Todo.
 * The default run also builds the base commit of this branch (its merge base with origin/main)
 * and repeats the steps: that build must create the card and refuse the move, leaving Backlog.
 *
 * --installed: only the installed `devd`, whose release must hold the head commit.
 *
 * The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1. A wrong call exits 2.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const outArg = argv[argv.indexOf("--out") + 1];
if (!argv.includes("--out") || outArg === undefined) {
  console.error("usage: bun scripts/readme-card-check.ts --out DIR [--installed]");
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

const cleanEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => e[1] !== undefined && !/^(DEVD_|COMPOSE_)/.test(e[0]),
    ),
  );
/**
 * Runs a command in its own process group. The deadline is kept here, not in the child, and the
 * whole group is killed and reaped when the command ends or runs out of time, so no descendant
 * outlives the call or holds the output pipes.
 */
const sh = async (
  cmd: string[],
  cwd: string,
  env: Record<string, string> = {},
  seconds = 120,
): Promise<{ code: number; text: string }> => {
  const child = spawn(cmd[0] ?? "", cmd.slice(1), {
    cwd,
    env: { ...cleanEnv(), ...env },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (d: Buffer) => chunks.push(d));
  child.stderr.on("data", (d: Buffer) => chunks.push(d));
  const killGroup = (): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group has ended.
    }
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, seconds * 1000);
  const code = await new Promise<number>((done) => {
    child.on("error", () => done(1));
    // `close` comes after the output pipes end, so the text is whole; the group is killed first
    // on exit so a descendant cannot hold the pipes open.
    child.on("exit", killGroup);
    child.on("close", (c) => done(c ?? 1));
  });
  clearTimeout(timer);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return { code: timedOut ? 124 : code, text };
};
const git = (cwd: string, ...args: string[]) =>
  sh(["git", ...args], cwd, {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  });

const GOAL = "The tool `hello` prints a greeting for a name given on the command line.";
const CARD = `## Goal\n\n${GOAL}\n\n## Acceptance criteria\n\n1. \`hello Ada\` prints \`Hello, Ada!\` and exits 0.\n2. \`hello\` with no name prints \`Hello, world!\` and exits 0.\n3. A unit test covers both calls.\n`;
const PROJECT = "readme";

/** One scratch home; runs the two README commands with `devd`; returns what they did. */
async function trial(label: string, devd: string, pathPrefix: string) {
  const scratch = join(out, `scratch-${label}`);
  const home = join(scratch, ".devd");
  const repo = join(scratch, "repo");
  const tracker = join(scratch, "tracker.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# tiny\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "base");
  await git(scratch, "init", "-q", "--bare", "-b", "main", join(scratch, "origin.git"));
  await git(repo, "remote", "add", "origin", join(scratch, "origin.git"));
  await git(repo, "push", "-q", "origin", "main");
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
    join(home, "config.json"),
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
        [PROJECT]: { repo, connection: "main", teams: ["T"], owns: { projects: ["project-1"] } },
      },
      model_registry: [{ alias: "worker", provider: "anthropic", model: "claude-sonnet-5-5" }],
      claude_model: "worker",
      reviewers: { decision: [{ tool: "claude" }], spec: [{ tool: "claude" }] },
      tick: { ready_floor: 5, auto_spawn: false },
      machines: { hq: { slots: 1, disk: { warning_free_gib: 1, critical_free_gib: 1 } } },
    }),
  );
  const env = { DEVD_HOME: home, PATH: `${pathPrefix}${process.env.PATH ?? ""}` };
  const file = join(scratch, "card.md");
  writeFileSync(file, CARD);
  const made = await sh(
    [
      devd,
      "card",
      "create",
      "Add a greeting",
      "--project",
      PROJECT,
      "--type",
      "feature",
      "--priority",
      "medium",
      "--body-file",
      file,
    ],
    scratch,
    env,
  );
  const id = made.text.split(/\s+/)[0] ?? "";
  const stateOf = (): string =>
    z
      .object({ cards: z.array(z.object({ id: z.string(), state: z.string() })) })
      .parse(JSON.parse(readFileSync(tracker, "utf8")))
      .cards.find((c) => c.id === id)?.state ?? "(missing)";
  const afterCreate = stateOf();
  const moved = await sh([devd, "card", "move", id, "ready", "--project", PROJECT], scratch, env);
  const afterMove = stateOf();
  say(`${label}: card create exit ${made.code}, id ${id}, state ${afterCreate}`);
  say(`${label}: card move ${id} ready exit ${moved.code}, state ${afterMove}`);
  if (moved.code !== 0) say(`${label}: move output: ${moved.text.slice(0, 300)}`);
  return { made, moved, afterCreate, afterMove };
}

let devd: string;
if (installed) {
  devd = "devd";
  const version = (await sh([devd, "--version"], out)).text.split(/\s+/)[0] ?? "";
  const head = (await git(here, "rev-parse", "HEAD")).text;
  await git(here, "fetch", "--tags", "--quiet", "origin");
  const held =
    version !== "" &&
    (await git(here, "merge-base", "--is-ancestor", head, `refs/tags/v${version}`)).code === 0;
  say(`installed release: ${version || "(unreadable)"}`);
  check(held, `the installed devd ${version || "(unreadable)"} holds the head commit ${head}`);
  if (!held) finish();
  const r = await trial("installed", devd, "");
  check(r.made.code === 0 && r.moved.code === 0, "both README commands exit 0");
  check(r.afterMove === "Todo", `the card is in Todo right after the move (${r.afterMove})`);
  finish();
}

const build = async (label: string, tree: string): Promise<string> => {
  const bin = join(out, `bin-${label}`);
  mkdirSync(bin, { recursive: true });
  const exe = join(bin, "devd");
  const r = await sh(["bash", join(tree, "scripts", "build-binary.sh"), exe], tree, {}, 400);
  check(r.code === 0, `${label}: the CLI builds (exit ${r.code})`);
  if (r.code !== 0) finish();
  return exe;
};

const head = await build("head", here);
const now = await trial("head", head, `${join(out, "bin-head")}:`);
check(now.made.code === 0 && now.moved.code === 0, "head: both README commands exit 0");
check(
  now.afterMove === "Todo",
  `head: the card is in Todo right after the move (${now.afterMove})`,
);

const baseSha = (await git(here, "merge-base", "HEAD", "origin/main")).text;
const tree = join(out, "base-tree");
const added = await git(here, "worktree", "add", "--detach", tree, baseSha);
check(added.code === 0, `the base commit ${baseSha} is checked out`);
if (added.code !== 0) finish();
try {
  await sh(["ln", "-s", join(here, "node_modules"), join(tree, "node_modules")], tree);
  const base = await build("base", tree);
  const old = await trial("base", base, `${join(out, "bin-base")}:`);
  check(old.made.code === 0, "base: the card is created");
  check(
    old.moved.code === 1 && old.moved.text.includes("has a malformed criterion record"),
    `base: the move is refused for the criterion record (exit ${old.moved.code})`,
  );
  check(old.afterMove === "Backlog", `base: the card stays in Backlog (${old.afterMove})`);
} finally {
  await git(here, "worktree", "remove", "--force", tree);
}
finish();
