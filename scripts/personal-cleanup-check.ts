// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script reads its own environment.
// biome-ignore-all lint/plugin: a check script reads wall time itself.
/**
 * Real run: the hourly cleanup on a personal machine removes only what devd made.
 *
 * usage: bun scripts/personal-cleanup-check.ts --out DIR [--installed] [--base REV]
 *
 * Each case makes a scratch home with a stand-in `crontab` (a file) and a stand-in `docker` (it
 * logs each call). The home holds a cron line of the user with a docker prune and a 30 days old
 * Claude conversation folder of a user project. The case runs the real `devd machine sync --local`,
 * then the exact command of the cron line that the sync wrote.
 *   - head, no config and a config with no `machines` and no `hq`: the cron line of the user stays,
 *     the conversation folder stays and docker gets no command that removes something;
 *   - head, a config with `machines`: the cron line holds DEVD_CLEANUP_SCOPE=machine and the
 *     conversation folder is archived;
 *   - base commit (--base, default: the parent of the commit that added this script), no config:
 *     the conversation folder is archived and the cron line of the user is gone.
 *
 * --installed: the head steps only, with the `devd` of the path (the installed one).
 * It reads and writes only its scratch folder; the tmp folder and the tmux folder of the cleanup
 * point into it.
 *
 * The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1, 2 (usage).
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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
    "usage: bun scripts/personal-cleanup-check.ts --out DIR [--installed] [--base REV]",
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
  say(`RESULT: ${failures === 0 ? "PASS" : "FAIL"}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(failures === 0 ? 0 : 1);
};

const SYSTEM_PATH = "/usr/bin:/bin";
const USER_LINE = "0 3 * * * docker system prune -f --volumes";
const FOLDER = "-home-user-work-myapp-personal-check";
const DAY = 86_400;

type Run = { status: number; stdout: string; stderr: string };
const sh = (cmd: string, args: string[], env: Record<string, string>, cwd = here): Run => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 180_000 });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

/** The devd to run: the installed one, or the CLI of the checkout `src`. */
type Devd = { cmd: string; args: string[] };

type Case = { name: string; config: object | null; devd: Devd };

function runCase(c: Case): {
  table: string;
  folderKept: boolean;
  archives: number;
  dockerCalls: string[];
  cronLine: string;
  syncStatus: number;
  cronStatus: number;
} {
  const root = join(out, c.name);
  const home = join(root, "home");
  const bin = join(root, "bin");
  const state = join(root, "state");
  for (const d of [home, bin, state, join(root, "tmproot"), join(root, "tmux")])
    mkdirSync(d, { recursive: true });
  const table = join(state, "cron-table");
  const calls = join(state, "docker-calls");
  writeFileSync(table, `${USER_LINE}\n`);
  writeFileSync(
    join(bin, "crontab"),
    `#!/bin/sh\nif [ "$1" = "-l" ]; then cat "${table}" 2>/dev/null; exit 0; fi\ncat >"${table}"\n`,
  );
  writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$*" >>"${calls}"\nexit 0\n`);
  chmodSync(join(bin, "crontab"), 0o755);
  chmodSync(join(bin, "docker"), 0o755);
  if (c.config !== null) {
    mkdirSync(join(home, ".devd"), { recursive: true });
    writeFileSync(join(home, ".devd/config.json"), JSON.stringify(c.config));
  }
  const projects = join(home, ".claude/projects");
  const folder = join(projects, FOLDER);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "s.jsonl"), "{}\n");
  const old = new Date(Date.now() - 30 * DAY * 1000);
  utimesSync(join(folder, "s.jsonl"), old, old);
  utimesSync(folder, old, old);

  const env: Record<string, string> = {
    HOME: home,
    PATH: `${bin}:${SYSTEM_PATH}`,
    DEVD_CLEANUP_TMPROOT: join(root, "tmproot"),
    DEVD_CLEANUP_TMUX_DIR: join(root, "tmux"),
    DEVD_CLEANUP_LOG: join(root, "disk-cleanup.log"),
  };
  const sync = sh(c.devd.cmd, [...c.devd.args, "machine", "sync", "--local"], env);
  say(
    `${c.name}: devd machine sync --local exit ${sync.status}: ${(sync.stdout + sync.stderr).trim()}`,
  );
  const text = readFileSync(table, "utf8");
  const cronLine = text.split("\n").find((l) => l.startsWith("17 ")) ?? "";
  let cronStatus = -1;
  if (cronLine !== "") {
    // The command of the cron line: what follows the five time fields.
    const command = cronLine.split(" ").slice(5).join(" ");
    const run = sh("sh", ["-c", command], env);
    cronStatus = run.status;
    say(`${c.name}: the cron command exit ${run.status}`);
  } else say(`${c.name}: the sync wrote no cron line`);
  const archive = join(home, ".devd/transcript-archive");
  return {
    table: text,
    folderKept: existsSync(folder),
    archives: existsSync(archive) ? readdirSync(archive).length : 0,
    dockerCalls: existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [],
    cronLine,
    syncStatus: sync.status,
    cronStatus,
  };
}

const ran = (name: string, r: { syncStatus: number; cronStatus: number }): void => {
  check(r.syncStatus === 0, `${name}: devd machine sync --local exits 0`);
  check(r.cronStatus === 0, `${name}: the cron command exits 0`);
};
const REMOVES = /\b(prune|rm|rmi|remove)\b/;
const head: Devd = installed
  ? { cmd: Bun.which("devd") ?? "devd", args: [] }
  : { cmd: process.execPath, args: [join(here, "src/cli/main.ts")] };

for (const c of [
  { name: "head-no-config", config: null },
  { name: "head-one-machine", config: { projects: {} } },
]) {
  const r = runCase({ ...c, devd: head });
  ran(c.name, r);
  check(r.table.includes(USER_LINE), `${c.name}: the cron line of the user stays`);
  check(
    r.cronLine !== "" && !r.cronLine.includes("DEVD_CLEANUP_SCOPE"),
    `${c.name}: no scope in the cron line`,
  );
  check(r.folderKept && r.archives === 0, `${c.name}: the conversation folder of the user stays`);
  check(
    r.dockerCalls.filter((l) => REMOVES.test(l)).length === 0,
    `${c.name}: docker gets no command that removes something`,
  );
}
{
  const r = runCase({
    name: "head-fleet",
    config: {
      machines: { w1: { slots: 1, ssh: { host: "w1.invalid", user: "u", key: "/nokey" } } },
    },
    devd: head,
  });
  ran("head-fleet", r);
  check(
    r.cronLine.includes("DEVD_CLEANUP_SCOPE=machine"),
    "head-fleet: the cron line holds the scope",
  );
  check(!r.folderKept && r.archives === 1, "head-fleet: the conversation folder is archived");
}

if (!installed) {
  const given = flag("--base");
  const added = sh(
    "git",
    ["log", "--diff-filter=A", "--format=%H", "--", "scripts/personal-cleanup-check.ts"],
    {
      PATH: SYSTEM_PATH,
    },
  )
    .stdout.trim()
    .split("\n")
    .pop();
  const base = given ?? (added ? `${added}^` : "HEAD^");
  const dir = join(out, "base-src");
  const add = sh("git", ["worktree", "add", "--detach", dir, base], { PATH: SYSTEM_PATH });
  if (add.status !== 0) {
    check(false, `base: git worktree add ${base} failed`);
  } else {
    symlinkSync(join(here, "node_modules"), join(dir, "node_modules"));
    const r = runCase({
      name: "base-no-config",
      config: null,
      devd: { cmd: process.execPath, args: [join(dir, "src/cli/main.ts")] },
    });
    ran("base-no-config", r);
    check(!r.table.includes(USER_LINE), "base: the cron line of the user is gone");
    check(!r.folderKept && r.archives === 1, "base: the conversation folder is archived");
    sh("git", ["worktree", "remove", "--force", dir], { PATH: SYSTEM_PATH });
  }
}
finish();
