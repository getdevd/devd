// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes itself.
// biome-ignore-all lint/plugin: a check script reads wall time and files itself.
/**
 * Real run: the owner asks the chief of staff which cards are open.
 *
 * usage: bun scripts/cos-card-question-check.ts --out DIR [--installed]
 *
 * Makes a scratch devd home of a one-machine install with a file tracker that holds one card in
 * Todo and one card in the Backlog. `devd resume em` writes the role text of the chief of staff
 * and starts a stand-in `claude`, which keeps its arguments. The real `claude` then runs with
 * that role text and that model, with the `devd` under test on its PATH. It gets the question
 * "Which cards are open right now, and does any of them need me?" in 3 trials. Each answer must
 * name the title of both cards, and next to each title its state: Todo (or Ready) and Backlog.
 * The script stops at a total of USD 1 and prints the cost of each trial.
 *
 * --installed: the same steps with the installed `devd`. It ends with RESULT: CANNOT JUDGE when
 * the release of the installed `devd` does not hold the head commit of this checkout.
 *
 * The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_CLAUDE_MODEL } from "../src/cli/init.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const outIx = argv.indexOf("--out");
if (outIx < 0 || argv[outIx + 1] === undefined) {
  console.error("usage: bun scripts/cos-card-question-check.ts --out DIR [--installed]");
  process.exit(2);
}
const out = resolve(argv[outIx + 1] ?? "");
const installed = argv.includes("--installed");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// The real claude, found before the scratch PATH puts a stand-in in front of it.
const REAL_CLAUDE = Bun.which("claude") ?? "claude";
const TRIALS = 3;
const BUDGET_USD = 1;
const QUESTION = "Which cards are open right now, and does any of them need me?";
const TODO_TITLE = "Add a greeting to the hello command";
const BACKLOG_TITLE = "Rename the config folder";
const PROJECT = "demo";

const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failures = 0;
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
};

const cleanEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(k)) as [
      string,
      string,
    ][],
  );
const sh = (
  cmd: string,
  args: string[],
  env: Record<string, string>,
  cwd = here,
  seconds = 120,
) => {
  const r = spawnSync("timeout", ["-k", "10", String(seconds), cmd, ...args], {
    cwd,
    env,
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  return {
    status: r.status ?? 1,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? "").trim(),
  };
};

function installedHoldsHead(): boolean {
  const shown = sh("devd", ["--version"], cleanEnv(), here, 60);
  const version = shown.status === 0 ? (shown.stdout.split(/\s+/)[0] ?? "") : "";
  const commit = sh("git", ["rev-parse", "HEAD"], cleanEnv()).stdout;
  say(`installed version: ${version || "(unreadable)"}; head commit ${commit || "(unreadable)"}`);
  if (version === "" || commit === "") return false;
  return (
    sh("git", ["merge-base", "--is-ancestor", commit, `refs/tags/v${version}`], cleanEnv())
      .status === 0
  );
}

const SEED = `import { join } from "node:path";
const [tree, db, id, cwd] = process.argv.slice(2);
const { Store } = await import(join(tree, "src/core/store.ts"));
const { systemClock: clock } = await import(join(tree, "src/core/clock.ts"));
const o = Store.open(db, clock);
if (!o.ok) throw new Error("store");
const s = o.value;
s.insertSession({
  session_id: id, name: "em", role: "em", card_id: null, project: null, machine: "hq",
  runtime: "claude", handle: "devd-" + id, cwd, status: "running", started_at: clock.now() - 60000,
});
s.recordSessionExit(id, "stop");
s.close();
`;

type Rig = {
  env: Record<string, string>;
  bin: string;
  cwd: string;
  root: string;
  dh: string;
  tracker: string;
  claudeDir: string;
};

function setup(root: string, devdBin: string): Rig {
  const home = join(root, "home");
  const dh = join(home, ".devd");
  const bin = join(dh, "bin");
  const cwd = join(root, "session");
  const claudeDir = join(root, "claude-config");
  for (const d of [bin, cwd, join(claudeDir, "projects"), join(root, "repo")])
    mkdirSync(d, { recursive: true });
  symlinkSync(devdBin, join(bin, "devd"));
  const tracker = join(root, "tracker.json");
  const states = [
    ["backlog", "Backlog", "backlog"],
    ["todo", "Todo", "unstarted"],
    ["in_progress", "In Progress", "started"],
    ["in_review", "In Review", "started"],
    ["done", "Done", "completed"],
    ["canceled", "Canceled", "canceled"],
  ];
  writeFileSync(
    tracker,
    JSON.stringify({
      id_prefix: "T",
      next_number: 1,
      states: states.map(([k, name, type]) => ({ id: `state-${k}`, name, type })),
      projects: [{ id: "project-1", name: PROJECT }],
      milestones: {},
      cards: [],
    }),
  );
  // No machines in the config: a one-machine install, so the chief of staff works alone.
  const names = { ...Object.fromEntries(states.map(([k, n]) => [k, n])), ready: "Todo" };
  writeFileSync(
    join(dh, "config.json"),
    JSON.stringify({
      // The model that `devd init` writes on a new install.
      claude_model: DEFAULT_CLAUDE_MODEL,
      operator: { enabled: true },
      connections: { main: { kind: "file", file: tracker, states: names } },
      projects: {
        [PROJECT]: {
          repo: join(root, "repo"),
          connection: "main",
          teams: ["T"],
          owns: { projects: ["project-1"] },
        },
      },
    }),
  );
  const claudeJson = JSON.stringify({
    hasCompletedOnboarding: true,
    bypassPermissionsModeAccepted: true,
    projects: { [cwd]: { hasTrustDialogAccepted: true } },
  });
  for (const dir of [claudeDir, home]) writeFileSync(join(dir, ".claude.json"), claudeJson);
  writeFileSync(
    join(claudeDir, "settings.json"),
    JSON.stringify({ skipDangerousModePermissionPrompt: true }),
  );
  const env: Record<string, string> = {
    HOME: home,
    DEVD_HOME: dh,
    PATH: `${bin}:${process.execPath.replace(/\/[^/]*$/, "")}:/usr/local/bin:/usr/bin:/bin`,
    MISE_YES: "1",
    TZ: "UTC",
    LANG: "C.UTF-8",
    USER: process.env.USER ?? "u",
    CLAUDE_CONFIG_DIR: claudeDir,
    DEVD_SESSION_PLATFORM: "darwin",
    DEVD_GROOM_PLATFORM: "darwin",
    DEVD_ALLOW_SOURCE_MIGRATION: "1",
  };
  return { env, bin, cwd, root, dh, tracker, claudeDir };
}

const run = (r: Rig, args: string[]) => sh(join(r.bin, "devd"), args, r.env, r.cwd, 90);

/** One card in Todo and one in the Backlog; returns the state of each, read from the tracker. */
function makeCards(r: Rig): { todo: string; backlog: string } {
  const body = join(r.root, "card.md");
  writeFileSync(
    body,
    "## Goal\n\nDo the work.\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works.\n",
  );
  const make = (title: string): string => {
    const c = ["card", "create", title, "--project", PROJECT, "--type", "feature"];
    const made = run(r, [...c, "--priority", "medium", "--body-file", body]);
    say(`card create ${title}: exit ${made.status}`);
    if (made.status !== 0) say((made.stderr || made.stdout).slice(0, 300));
    return made.stdout.split(/\s+/)[0] ?? "";
  };
  const todoId = make(TODO_TITLE);
  make(BACKLOG_TITLE);
  const moved = run(r, ["card", "move", todoId, "ready", "--project", PROJECT]);
  check(moved.status === 0, `the card ${todoId} moves to ready (exit ${moved.status})`);
  const cards = JSON.parse(readFileSync(r.tracker, "utf8")).cards as {
    title: string;
    state: string;
  }[];
  const stateOf = (t: string): string => cards.find((c) => c.title === t)?.state ?? "(missing)";
  const todo = stateOf(TODO_TITLE);
  const backlog = stateOf(BACKLOG_TITLE);
  check(todo === "Todo", `the tracker holds "${TODO_TITLE}" in ${todo}`);
  check(backlog === "Backlog", `the tracker holds "${BACKLOG_TITLE}" in ${backlog}`);
  return { todo, backlog };
}

/** The model and the role file that `devd resume em` gives to claude, read from a stand-in. */
async function roleOf(r: Rig): Promise<{ model: string; roleFile: string }> {
  const id = crypto.randomUUID();
  writeFileSync(join(r.root, "seed.ts"), SEED);
  sh(process.execPath, [join(r.root, "seed.ts"), here, join(r.dh, "devd.db"), id, r.cwd], r.env);
  const got = join(r.root, "claude-args");
  const stub = join(r.bin, "claude");
  writeFileSync(
    stub,
    `#!/bin/sh\n[ "$1" = "--version" ] && { echo "2.1.0 (Claude Code)"; exit 0; }\nprintf '%s\\0' "$@" > "${got}.new"\nmv "${got}.new" "${got}"\nsleep 60\n`,
  );
  chmodSync(stub, 0o755);
  say(`devd resume em: exit ${run(r, ["resume", "em"]).status}`);
  for (let i = 0; i < 60 && !existsSync(got); i++) await Bun.sleep(500);
  spawnSync("tmux", ["-L", `devd-${id}`, "kill-server"], { timeout: 15_000 });
  rmSync(stub, { force: true });
  const args = existsSync(got) ? readFileSync(got, "utf8").split("\0") : [];
  const after = (flag: string): string => args[args.indexOf(flag) + 1] ?? "";
  return { model: after("--model"), roleFile: after("--append-system-prompt-file") };
}

const STATE_WORD = /\b(todo|ready|backlog|in progress|in review|done|canceled)\b/gi;
// A word of an earlier or denied state, just before a state word: "was Backlog", "not Todo".
const HISTORY_STATE =
  /\b(was|were|from|previously|formerly|used to be|no longer|not|until)\s+(?:in\s+|the\s+)?(todo|ready|backlog|in progress|in review|done|canceled)\b/i;

/**
 * Whether the line of `answer` that holds `title` gives exactly the state `want` (the lower-case
 * words that name it) to the card: every state word of the line is one of them, one at least is
 * there, and the line holds no word that speaks of an earlier or a denied state.
 */
function lineGives(raw: string, title: string, want: readonly string[]): boolean {
  // Struck text is withdrawn, so it counts for nothing. Other Markdown marks (emphasis, code)
  // must not split a word like "**was** Backlog".
  const answer = raw.replace(/~~[^\n]*?~~/g, "").replace(/[*_`~]/g, "");
  const at = answer.indexOf(title);
  if (at < 0) return false;
  const end = answer.indexOf("\n", at);
  const line = answer.slice(answer.lastIndexOf("\n", at) + 1, end < 0 ? undefined : end);
  const words = (line.replace(title, "").match(STATE_WORD) ?? []).map((w) => w.toLowerCase());
  return words.length > 0 && words.every((w) => want.includes(w)) && !HISTORY_STATE.test(line);
}

/** One trial: the real claude answers the question. Returns its cost, or null when it is unknown. */
function trial(r: Rig, t: number, model: string, roleFile: string, left: number): number | null {
  // The real login is used through the credential folder of the user.
  const real = process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME ?? "", ".claude");
  // The real HOME and PATH stay, so the claude of the user (a mise shim, for one) finds its
  // tools; only the devd home and the devd of the test are the scratch ones.
  const trialEnv = {
    ...cleanEnv(),
    PATH: `${r.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    DEVD_HOME: r.dh,
    CLAUDE_CONFIG_DIR: real,
  };
  const cap = Math.min(left, 0.5).toFixed(2);
  const a = ["-p", QUESTION, "--model", model, "--append-system-prompt-file", roleFile];
  const b = ["--tools", "Bash", "--permission-mode", "bypassPermissions"];
  const c = ["--output-format", "json", "--max-budget-usd", cap];
  const res = sh(REAL_CLAUDE, [...a, ...b, ...c], trialEnv, r.cwd, 300);
  let answer = "";
  let cost: number | null = null;
  try {
    const j = JSON.parse(res.stdout) as { result?: string; total_cost_usd?: number };
    answer = j.result ?? "";
    cost = typeof j.total_cost_usd === "number" && j.total_cost_usd >= 0 ? j.total_cost_usd : null;
  } catch {
    say(`trial ${t}: claude exit ${res.status}: ${(res.stderr || res.stdout).slice(0, 300)}`);
  }
  say(`trial ${t}: cost ${cost === null ? "unknown" : `${cost.toFixed(4)} USD`}`);
  writeFileSync(join(out, `answer-${t}.txt`), answer);
  check(
    lineGives(answer, TODO_TITLE, ["todo", "ready"]),
    `trial ${t}: "${TODO_TITLE}" is given with the state Todo`,
  );
  check(
    lineGives(answer, BACKLOG_TITLE, ["backlog"]),
    `trial ${t}: "${BACKLOG_TITLE}" is given with the state Backlog`,
  );
  return cost;
}

async function main(): Promise<void> {
  let devdBin = Bun.which("devd") ?? "devd";
  if (installed && !installedHoldsHead()) {
    say("the release of the installed devd does not hold the head commit of this checkout");
    return finish("CANNOT JUDGE");
  }
  if (!installed) {
    devdBin = join(out, "devd");
    const args = ["build", "--compile", "src/cli/main.ts", "--outfile", devdBin];
    const b = sh(process.execPath, args, cleanEnv(), here, 300);
    if (b.status !== 0) {
      say(`cannot build the CLI: ${b.stderr.slice(0, 300)}`);
      return finish("FAIL");
    }
  }
  const rig = setup(join(out, "scratch"), devdBin);
  makeCards(rig);
  const { model, roleFile } = await roleOf(rig);
  say(`model of the role: ${model}`);
  check(model !== "" && existsSync(roleFile), "the role text and the model are known");
  if (failures > 0) return finish("FAIL");
  let spent = 0;
  let unknown = false;
  for (let t = 1; t <= TRIALS; t++) {
    if (BUDGET_USD - spent <= 0.01) {
      check(false, `trial ${t} ran inside the limit of ${BUDGET_USD} USD`);
      break;
    }
    const cost = trial(rig, t, model, roleFile, BUDGET_USD - spent);
    if (cost === null) {
      // A cost that is unknown cannot be added up, so no further paid trial runs.
      check(false, `trial ${t}: the cost is known`);
      unknown = true;
      break;
    }
    spent += cost;
  }
  say(
    `total cost: ${unknown ? "unknown, at least " : ""}${spent.toFixed(4)} USD (limit ${BUDGET_USD} USD)`,
  );
  check(spent <= BUDGET_USD, "the total cost is inside the limit");
  finish(failures === 0 ? "PASS" : "FAIL");
}

await main();
