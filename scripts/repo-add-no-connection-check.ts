// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
/**
 * Real run of `devd repo add` for a project that has no tracker connection.
 *
 * usage: bun scripts/repo-add-no-connection-check.ts --out DIR [--installed] [--base REV]
 *
 * Makes a scratch home whose global config holds a file tracker connection and one project bound
 * to it. The real `devd repo add` registers a second git repository under a new project name. It
 * must exit 0 and say that the project has no tracker connection, and name `devd init` and the
 * path of the repository. The real `devd card create` for that project must then exit non-zero
 * and say the same. The same repo add call with the base commit (--base, default: the parent of
 * the commit that added this script) must say "is active".
 *
 * --installed: the steps of the head use the installed `devd`, which must hold the head commit.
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
  console.error(
    "usage: bun scripts/repo-add-no-connection-check.ts --out DIR [--installed] [--base REV]",
  );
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

const sh = (cmd: string, args: string[], cwd: string, env?: Record<string, string>) => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 180_000 });
  return { status: r.status ?? 1, text: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};
const git = (cwd: string, ...args: string[]) => sh("git", args, cwd);

const scratch = join(out, "scratch");
const home = join(scratch, "home");
const dh = join(home, ".devd");
const tracker = join(scratch, "tracker.json");
mkdirSync(dh, { recursive: true });
writeFileSync(
  tracker,
  JSON.stringify({
    id_prefix: "T",
    next_number: 1,
    states: [
      ["backlog", "Backlog", "backlog"],
      ["todo", "Todo", "unstarted"],
    ].map(([k, name, type]) => ({ id: `state-${k}`, name, type })),
    projects: [{ id: "project-1", name: "bound" }],
    milestones: {},
    cards: [],
  }),
);
const STATE_NAMES = {
  backlog: "Backlog",
  todo: "Todo",
  ready: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};
writeFileSync(
  join(dh, "config.json"),
  JSON.stringify({
    connections: { main: { kind: "file", file: tracker, states: STATE_NAMES } },
    projects: {
      bound: {
        repo: join(scratch, "bound-repo"),
        connection: "main",
        teams: ["T"],
        owns: { projects: ["project-1"] },
      },
    },
  }),
);
mkdirSync(join(scratch, "bound-repo"), { recursive: true });

/** A real git repo with a custom gate: the stack is unknown, so the gate flags give it. */
function makeRepo(name: string): string {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "check@example.invalid");
  git(dir, "config", "user.name", "check");
  writeFileSync(join(dir, "README.md"), "# scratch\n");
  writeFileSync(
    join(dir, "gate.sh"),
    'mkdir -p .devd\necho "<testsuites/>" > .devd/test-report.xml\n',
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Start the scratch repository");
  return dir;
}

const env = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  DEVD_HOME: dh,
  TZ: "UTC",
  LANG: "C.UTF-8",
};
const repoAddArgs = (repo: string, project: string): string[] => [
  "repo",
  "add",
  repo,
  "--project",
  project,
  "--default-branch",
  "main",
  "--policy",
  "library",
  "--setup",
  "true",
  "--lint",
  "true",
  "--test",
  "sh gate.sh",
  "--test-report",
  ".devd/test-report.xml",
  "--targeted",
  "true",
  "--test-glob",
  "test/**",
];

const head: string[] = installed ? ["devd"] : [process.execPath, join(here, "src/cli/main.ts")];
const runWith = (cli: string[], args: string[], cwd: string) => {
  const [cmd, ...pre] = cli;
  return sh(cmd ?? "devd", [...pre, ...args], cwd, env);
};

if (installed) {
  const version = runWith(head, ["--version"], scratch).text.split(/\s+/)[0] ?? "";
  const sha = git(here, "rev-parse", "HEAD").text;
  git(here, "fetch", "--tags", "--quiet", "origin");
  const holds =
    version !== "" &&
    git(here, "merge-base", "--is-ancestor", sha, `refs/tags/v${version}`).status === 0;
  check(holds, `the installed devd ${version || "(unreadable)"} holds the head commit ${sha}`);
}

const repo = makeRepo("second-repo");
const added = runWith(head, repoAddArgs(repo, "second"), repo);
say(`head repo add exit ${added.status}:\n${added.text}`);
check(added.status === 0, "repo add exits 0");
check(
  added.text.includes("has no tracker connection"),
  "repo add says the project has no tracker connection",
);
check(
  added.text.includes("devd init") && added.text.includes(repo),
  `repo add names devd init and ${repo}`,
);
check(!added.text.includes("is active"), "repo add does not say the project is active");

const card = join(scratch, "card.md");
writeFileSync(
  card,
  "## Goal\n\nSay hello.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works.\n",
);
const created = runWith(
  head,
  [
    "card",
    "create",
    "Say hello",
    "--body-file",
    card,
    "--type",
    "feature",
    "--priority",
    "medium",
    "--project",
    "second",
  ],
  scratch,
);
say(`card create exit ${created.status}: ${created.text.split("\n")[0]}`);
check(created.status !== 0, "card create exits non-zero");
check(
  created.text.includes("has no tracker connection"),
  "card create says the project has no tracker connection",
);

if (!installed) {
  const addedIn = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "-1",
    "--",
    "scripts/repo-add-no-connection-check.ts",
  ).text;
  const base = flag("--base") ?? `${addedIn}^`;
  const tree = join(scratch, "base-tree");
  const wt = git(here, "worktree", "add", "--detach", tree, base);
  if (wt.status !== 0) {
    check(false, `cannot check out ${base}: ${wt.text}`);
  } else {
    // Link the dependencies of this checkout so the base CLI can load.
    sh("ln", ["-s", join(here, "node_modules"), join(tree, "node_modules")], tree);
    const baseRepo = makeRepo("base-repo");
    const old = runWith(
      [process.execPath, join(tree, "src/cli/main.ts")],
      repoAddArgs(baseRepo, "basep"),
      baseRepo,
    );
    say(`base repo add exit ${old.status}:\n${old.text}`);
    check(old.text.includes("is active"), `repo add of base ${base} says "is active"`);
    git(here, "worktree", "remove", "--force", tree);
  }
}
finish();
