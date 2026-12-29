// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/plugin: a check script reads the tracker file and the store itself.
/**
 * Real run: the message of a groom that devd cannot finish names only steps that work.
 *
 * usage: bun scripts/stuck-card-check.ts --out DIR [--installed]
 *
 * Makes a scratch devd home with a file tracker, a git repository and two cards. A stand-in
 * `claude` takes the place of the model (no model call, no cost): its review fails a card text
 * until the text holds the marker OWNER-EDIT-MARKER, and its writer gives back text that devd discards.
 * Real `devd tick` passes end the groom of a card with the exit `spec-cap`. The report shows the
 * stored message: it names the card and does not hold `spec-decide`. The script then edits the
 * text of that card in the tracker, and a later tick must store a spec review of the new text.
 *
 * --installed: the same steps with the installed `devd`, whose release must hold the head commit.
 *
 * The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1. A wrong call exits 2.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
/** The stand-in for `claude`: it answers by the schema that the call names. */
function standIn(args: string[]): never {
  if (args[0] === "--version") {
    console.log("2.0.0 (stand-in)");
    process.exit(0);
  }
  if (args[0] === "auth") {
    console.log('{"loggedIn":true,"authMethod":"claude.ai"}');
    process.exit(0);
  }
  const prompt = readFileSync(0, "utf8");
  const schemaText = args[args.indexOf("--json-schema") + 1] ?? "{}";
  const reply = ((): Record<string, unknown> => {
    // The writer gives back text that is not a card, so devd discards it.
    if (schemaText.includes('"card_text"'))
      return { title: /## Title\n([^\n]*)/.exec(prompt)?.[1] ?? "Card", card_text: "not a card" };
    if (schemaText.includes('"findings"'))
      return { findings: [{ finding: "The card has no number for its limit.", kind: "flaw" }] };
    const edited = /OWNER-EDIT-MARKER/.test(prompt);
    return {
      verdict: edited ? "PASS" : "FAIL",
      review_text: edited
        ? "VERDICT: PASS"
        : "VERDICT: FAIL\n- [high] The card has no number for its limit.",
      untagged_slow_criteria: [],
      real_run_criteria: [],
      long_wait_criteria: [],
      beyond_title_criteria: [],
    };
  })();
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    structured_output: reply,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  if (args[args.indexOf("--output-format") + 1] === "stream-json")
    console.log('{"type":"system","subtype":"init","tools":[],"mcp_servers":[]}');
  console.log(JSON.stringify(result));
  process.exit(0);
}
if (argv[0] === "--stand-in") standIn(argv.slice(1));
const outArg = argv[argv.indexOf("--out") + 1];
if (!argv.includes("--out") || outArg === undefined) {
  console.error("usage: bun scripts/stuck-card-check.ts --out DIR [--installed]");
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
const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}, seconds = 120) => {
  const r = spawnSync(cmd[0] ?? "", cmd.slice(1), {
    cwd,
    env: { ...cleanEnv(), ...env },
    encoding: "utf8",
    timeout: seconds * 1000,
  });
  return { code: r.status ?? 1, text: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};
const git = (cwd: string, ...args: string[]) =>
  sh(["git", ...args], cwd, {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  });

const PROJECT = "stuck";
let scratch = "";
let home = "";
let repo = "";
let tracker = "";
let devd = "";
let env: Record<string, string> = {};

/** The installed `devd`; the run ends unless its release holds the head commit. */
function installedCli(): string {
  const version = sh(["devd", "--version"], scratch).text.split(/\s+/)[0] ?? "";
  const head = git(here, "rev-parse", "HEAD").text;
  git(here, "fetch", "--tags", "--quiet", "origin");
  const held =
    version !== "" &&
    git(here, "merge-base", "--is-ancestor", head, `refs/tags/v${version}`).code === 0;
  check(held, `the installed devd ${version || "(unreadable)"} holds the head commit ${head}`);
  if (!held) finish();
  return "devd";
}

/** A build of this tree in `dir/bin`. */
function builtCli(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const name = join(bin, "devd");
  const built = sh(["bash", join(here, "scripts", "build-binary.sh"), name], here, {}, 400);
  check(built.code === 0, `the CLI of this checkout builds (exit ${built.code})`);
  if (built.code !== 0) finish();
  return name;
}

/** Makes a scratch devd home, a repository and the CLI of this tree in `dir`. */
function prepare(dir: string, extraPath = ""): void {
  scratch = join(dir, "scratch");
  home = join(scratch, ".devd");
  repo = join(scratch, "repo");
  tracker = join(scratch, "tracker.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify({ name: "tiny-cli", type: "module", scripts: { test: "bun test" } }),
  );
  writeFileSync(join(repo, "src", "index.ts"), 'console.log("tiny-cli");\n');
  writeFileSync(join(repo, "README.md"), "# tiny-cli\n\nA small bun command line tool.\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  git(scratch, "init", "-q", "--bare", "-b", "main", join(scratch, "origin.git"));
  git(repo, "remote", "add", "origin", join(scratch, "origin.git"));
  git(repo, "push", "-q", "origin", "main");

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
      connections: { main: { kind: "file", file: tracker, states: STATE_NAMES } },
      projects: {
        [PROJECT]: {
          repo,
          connection: "main",
          teams: ["T"],
          owns: { projects: ["project-1"] },
        },
      },
      model_registry: [{ alias: "worker", provider: "anthropic", model: "claude-sonnet-5-5" }],
      claude_model: "worker",
      reviewers: { decision: [{ tool: "claude" }], spec: [{ tool: "claude" }] },
      tick: { ready_floor: 5, auto_spawn: false },
      machines: { hq: { slots: 1, disk: { warning_free_gib: 1, critical_free_gib: 1 } } },
    }),
  );

  devd = installed ? installedCli() : builtCli(dir);
  env = {
    DEVD_HOME: home,
    // The detached unit starts `devd` by name, so the built CLI must come first on the path.
    PATH: `${extraPath}${installed ? "" : `${join(dir, "bin")}:`}${process.env.PATH ?? ""}`,
    // The unit starts as a detached process, so no systemd is needed.
    DEVD_GROOM_PLATFORM: "darwin",
    ...(extraPath === "" ? {} : { HOME: join(dir, "home") }),
  };
}

type Tracked = { id: string; title: string; state: string; description: string };
const cardsOf = (): Tracked[] =>
  z
    .object({
      cards: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          state: z.string(),
          description: z.string().default(""),
        }),
      ),
    })
    .parse(JSON.parse(readFileSync(tracker, "utf8"))).cards;

const Row = z.object({ data: z.string() });
const events = (kind: string): Record<string, unknown>[] => {
  const db = join(home, "devd.db");
  if (!existsSync(db)) return [];
  const conn = new Database(db, { readonly: true });
  try {
    return conn
      .query(`SELECT data FROM events WHERE kind = '${kind}' ORDER BY id`)
      .all()
      .map((r) => z.record(z.string(), z.unknown()).parse(JSON.parse(Row.parse(r).data)));
  } finally {
    conn.close();
  }
};
/** The verdict of the newest spec review stored for the card. */
/** The verdicts of the spec reviews of `id` that cover the text with this hash, newest first. */
const verdictsOf = (id: string, sha: string): string[] => {
  const db = join(home, "devd.db");
  if (!existsSync(db)) return [];
  const conn = new Database(db, { readonly: true });
  try {
    const rows = conn
      .query(
        "SELECT verdict FROM spec_reviews WHERE card_id LIKE ? AND draft_sha256 = ? ORDER BY rowid DESC",
      )
      .all(`%${id}`, sha);
    return z
      .array(z.object({ verdict: z.string() }))
      .parse(rows)
      .map((r) => r.verdict);
  } finally {
    conn.close();
  }
};
/** The pids of the detached groom units of the scratch home that still run. */
function runningUnits(): number[] {
  const dir = join(home, "groom");
  if (!existsSync(dir)) return [];
  const pids: number[] = [];
  for (const name of readdirSync(dir)) {
    if (existsSync(join(dir, name, "result.json"))) continue;
    try {
      const pid = z
        .object({ pid: z.number() })
        .parse(JSON.parse(readFileSync(join(dir, name, "pid.json"), "utf8"))).pid;
      process.kill(pid, 0);
      pids.push(pid);
    } catch {
      // No pid file or the process has ended.
    }
  }
  return pids;
}

/** Waits up to 3 minutes for the running units; the ones left are killed (each is a process group leader). */
function awaitUnits(): void {
  const end = Date.now() + 180_000;
  while (runningUnits().length > 0 && Date.now() < end) sh(["sleep", "2"], scratch);
  for (const pid of runningUnits()) {
    say(`stopping the groom unit ${pid}`);
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group has ended.
    }
  }
}

/** The stand-in `claude` in `dir/home/.local/bin`, the first entry of the path of a phase; returns that entry. */
function standInPath(dir: string): string {
  const bin = join(dir, "home", ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const target = join(here, "scripts", "stuck-card-check.ts");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec bun "${target}" --stand-in "$@"\n`);
  // The reviewer falls back to `codex`; it must never make a model call.
  writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 1\n");
  for (const tool of ["claude", "codex"]) chmodSync(join(bin, tool), 0o755);
  return `${bin}:`;
}

const CARD = (n: number): string =>
  `## Goal\n\nThe tool \`hello${n}\` prints a greeting.\n\n## Acceptance criteria\n\nC1 | kind: unit | repo: stuck | run: \`bun test\` | output: /tmp/stuck-c1.txt | assert: It prints a greeting and exits 0.\n\n## Open decisions\n\nnone\n\n## No real run\n\nA unit test is the proof of this change.\n`;

prepare(out, standInPath(out));
for (const n of [1, 2]) {
  const file = join(scratch, `card-${n}.md`);
  writeFileSync(file, CARD(n));
  const made = sh(
    [
      devd,
      "card",
      "create",
      `Add greeting ${n}`,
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
  check(made.code === 0 && id !== "", `the CLI creates the card ${id} (exit ${made.code})`);
  if (made.code !== 0) finish();
}

let exitEvent: Record<string, unknown> | undefined;
for (let i = 1; i <= 12 && exitEvent === undefined; i++) {
  const r = sh([devd, "tick"], scratch, env, 150);
  say(`devd tick ${i}: exit ${r.code}`);
  awaitUnits();
  exitEvent = events("groom.exit").find((d) => d.exit === "spec-cap");
}
check(exitEvent !== undefined, "a groom ends with the exit spec-cap");
if (exitEvent === undefined) finish();
const card = String(exitEvent?.key ?? "").replace(/^groom-exit:/, "");
const stored = ((): string => {
  const db = new Database(join(home, "devd.db"), { readonly: true });
  try {
    const row = db.query("SELECT text FROM messages WHERE id = ?").get(Number(exitEvent?.message));
    return z.object({ text: z.string() }).safeParse(row).data?.text ?? "";
  } finally {
    db.close();
  }
})();
say(`the stored message: ${stored}`);
check(card !== "" && stored.includes(card), `the message names the card ${card}`);
check(!stored.includes("spec-decide"), "the message does not hold spec-decide");
check(/edit the card text/i.test(stored), "the message tells the reader to edit the card text");

// The step that works: edit the text in the tracker; a later tick reviews the new text.
const before = cardsOf().find((t) => t.id === card)?.description ?? "";
const edited = join(scratch, "edited.md");
writeFileSync(edited, `${before}\nOWNER-EDIT-MARKER\n`);
const edit = sh([devd, "card", "edit", card, "--body-file", edited], scratch, env);
check(edit.code === 0, `devd card edit changes the text of ${card} (exit ${edit.code})`);
const reviewed = (): Record<string, unknown> | undefined =>
  events("groom.step").find((d) => d.card === card && d.step === "review" && d.verdict === "PASS");
for (let i = 1; i <= 30 && reviewed() === undefined; i++) {
  const r = sh([devd, "tick"], scratch, env, 150);
  say(`devd tick after the edit ${i}: exit ${r.code}`);
  awaitUnits();
}
const after = cardsOf().find((t) => t.id === card)?.description ?? "";
const sha = createHash("sha256").update(after).digest("hex");
const stored1 = verdictsOf(card, sha);
check(after.includes("OWNER-EDIT-MARKER"), `the tracker holds the edited text of ${card}`);
check(
  stored1[0] === "PASS",
  `a stored spec review of the edited text of ${card} (sha256 ${sha.slice(0, 12)}) is PASS (stored: ${stored1.join(",") || "none"})`,
);
finish();
