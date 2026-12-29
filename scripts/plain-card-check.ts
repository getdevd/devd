// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/plugin: a check script reads the tracker file and the store itself.
/**
 * Real run: devd corrects a card with plain numbered criteria into a card that can start.
 *
 * usage: bun scripts/plain-card-check.ts --out DIR [--installed] [--no-headings]
 *
 * Makes a scratch devd home with a file tracker, a git repository of a small bun command line
 * tool and `tick.auto_spawn` false. The real CLI creates a card with a goal and a plain numbered
 * list of criteria, and real `devd tick` passes with the real model correct it. A second, different
 * card follows. The first trial is measured: the second runs only when twice its cost fits the
 * budget of USD 3 and its review count fits the cap of 8 reviews. Each card must end in Todo with
 * a passed review, its goal section unchanged and criteria that the parser reads.
 *
 * --installed: the same steps with the installed `devd`, whose release must hold the head commit.
 *
 * --no-headings: the card is prose with a numbered list and has no heading. A stand-in `claude`
 * takes the place of the model (no model call, no cost). `devd tick` of this tree must save a text
 * with `## Goal` and `## Acceptance criteria`, and its text review must store PASS. The same steps
 * with a build of the base commit (the merge base with origin/main) must save no text. With
 * --installed only the first part runs.
 *
 * The last line is RESULT: PASS or RESULT: FAIL. Exit: 0, 1. A wrong call exits 2.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { readCriteria } from "../src/core/card-criteria.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
/**
 * The stand-in for `claude` (--no-headings): it answers by the schema that the call names. A
 * finding list gets one flaw; a spec review passes a card with both headings; the writer gives
 * the card back with `## Goal` and `## Acceptance criteria` built from its own words.
 */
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
    if (schemaText.includes('"card_text"')) {
      const title = /## Title\n([^\n]*)/.exec(prompt)?.[1] ?? "Card";
      const card = /## Card text\n([\s\S]*?)\n\n## Findings\n/.exec(prompt)?.[1] ?? "";
      const items = card
        .split("\n")
        .map((l) => /^\s*\d+[.)]\s+(.*\S)\s*$/.exec(l)?.[1])
        .filter((t): t is string => t !== undefined);
      const goal =
        card
          .split(/\n\s*\n/)
          .map((b) => b.replace(/^[#*\s]*(Goal|Acceptance criteria)[:*\s]*/i, "").trim())
          .find((b) => b !== "" && !/^\d+[.)]\s/.test(b)) ?? "";
      const criteria = items.map(
        (t, i) =>
          `C${i + 1} | kind: unit | repo: plain | run: \`bun test\` | output: /tmp/plain-c${i + 1}.txt | assert: ${t}`,
      );
      const text = `## Goal\n\n${goal}\n\n## Acceptance criteria\n\n${criteria.join("\n")}\n\n## Open decisions\n\nnone\n\n## No real run\n\nA unit test is the proof of this change.\n`;
      return { title, card_text: text };
    }
    if (schemaText.includes('"findings"'))
      return {
        findings: [{ finding: "The card has no numbered acceptance criteria.", kind: "flaw" }],
      };
    const headed = /## Goal\n/.test(prompt) && /## Acceptance criteria\n/.test(prompt);
    return {
      verdict: headed ? "PASS" : "FAIL",
      review_text: headed
        ? "VERDICT: PASS"
        : "VERDICT: FAIL\n- [high] The card has no goal and criteria sections.",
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
  console.error("usage: bun scripts/plain-card-check.ts --out DIR [--installed] [--no-headings]");
  process.exit(2);
}
const out = resolve(outArg);
const installed = argv.includes("--installed");
const noHeadings = argv.includes("--no-headings");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const BUDGET_USD = 3;
const REVIEW_CAP = 8;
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

const CARDS = [
  {
    title: "Add a greeting command",
    goal: "The tool `hello` prints a greeting for a name given on the command line.",
    criteria: [
      "`bun src/hello.ts Ada` prints `Hello, Ada!` and exits 0.",
      "`bun src/hello.ts` with no name prints `Hello, world!` and exits 0.",
      "A unit test covers both calls.",
    ],
  },
  {
    title: "Count the words of a file",
    goal: "The tool `wc` prints the number of words of a file named on the command line.",
    criteria: [
      "`bun src/wc.ts notes.txt` prints the word count of that file and exits 0.",
      "A missing file prints an error on stderr and exits 1.",
      "A unit test covers the count of a file with 3 words.",
    ],
  },
] as const;

const cardText = (c: (typeof CARDS)[number]): string =>
  `## Goal\n\n${c.goal}\n\n## Acceptance criteria\n\n${c.criteria.map((t, i) => `${i + 1}. ${t}`).join("\n")}\n`;
const goalOf = (text: string): string =>
  /## Goal\s*\n([\s\S]*?)(?=\n## |$)/.exec(text)?.[1]?.trim() ?? "";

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

const PROJECT = "plain";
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

/** A build of this tree, or of the commit `base`, in `dir/bin`. */
function builtCli(dir: string, base: string | undefined): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const name = join(bin, "devd");
  let src = here;
  if (base !== undefined) {
    src = join(dir, "base-src");
    git(here, "worktree", "add", "--detach", src, base);
    symlinkSync(join(here, "node_modules"), join(src, "node_modules"));
  }
  const built = sh(["bash", join(here, "scripts", "build-binary.sh"), name], src, {}, 400);
  if (base !== undefined) git(here, "worktree", "remove", "--force", src);
  check(built.code === 0, `the CLI of this checkout builds (exit ${built.code})`);
  if (built.code !== 0) finish();
  return name;
}

/** Makes a scratch devd home, a repository and the CLI of this tree, or of the commit `base`, in `dir`. */
function prepare(dir: string, base?: string, extraPath = ""): void {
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

  devd = installed ? installedCli() : builtCli(dir, base);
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
const lastVerdict = (id: string): string => {
  const db = join(home, "devd.db");
  if (!existsSync(db)) return "none";
  const conn = new Database(db, { readonly: true });
  try {
    const row = conn
      .query("SELECT verdict FROM spec_reviews WHERE card_id LIKE ? ORDER BY rowid DESC LIMIT 1")
      .get(`%${id}`);
    return z.object({ verdict: z.string() }).safeParse(row).data?.verdict ?? "none";
  } finally {
    conn.close();
  }
};
const num = (v: unknown): number => (typeof v === "number" ? v : 0);
/** The cost, the writer rounds and the reviews of the groom of one card: its newest record. */
const groomOf = (id: string) => {
  const last = events("groom.state")
    .filter((d) => d.card === id)
    .at(-1);
  return {
    cost: num(last?.cost_usd),
    writers: num(last?.writer_rounds),
    reviews: num(last?.reviews),
  };
};

/** The cost of the dearest single call so far; USD 1 before any call is recorded. */
const dearestCall = (): number => {
  const costs = events("groom.step").map((e) => num(e.cost_usd));
  return Math.max(1.1, ...costs);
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

const PROSE = {
  title: "Add a greeting command",
  text: [
    "The tool hello prints a greeting for a name given on the command line.",
    "",
    "1. `bun src/hello.ts Ada` prints `Hello, Ada!` and exits 0.",
    "2. `bun src/hello.ts` with no name prints `Hello, world!` and exits 0.",
    "3. A unit test covers both calls.",
    "",
  ].join("\n"),
};

/** The stand-in `claude` in `dir/home/.local/bin`, the first entry of the path of a phase; returns that entry. */
function standInPath(dir: string): string {
  const bin = join(dir, "home", ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const target = join(here, "scripts", "plain-card-check.ts");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec bun "${target}" --stand-in "$@"\n`);
  // The reviewer falls back to `codex`; it must never make a model call.
  writeFileSync(join(bin, "codex"), "#!/bin/sh\nexit 1\n");
  for (const tool of ["claude", "codex"]) chmodSync(join(bin, tool), 0o755);
  return `${bin}:`;
}

/** One phase of --no-headings: the plain card, `devd tick` until it ends, then what the store holds. */
function plainPhase(tag: string, base: string | undefined, ticks: number) {
  const dir = join(out, tag);
  mkdirSync(dir, { recursive: true });
  prepare(dir, base, standInPath(dir));
  const file = join(scratch, "card.md");
  writeFileSync(file, PROSE.text);
  const made = sh(
    [
      devd,
      "card",
      "create",
      PROSE.title,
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
  check(
    made.code === 0 && id !== "",
    `${tag}: the CLI creates the plain card ${id} (exit ${made.code})`,
  );
  if (made.code !== 0) return finish();
  let failedTicks = 0;
  for (let i = 1; i <= ticks; i++) {
    const r = sh([devd, "tick"], scratch, env, 150);
    if (r.code !== 0) failedTicks += 1;
    say(`${tag}: devd tick ${i}: exit ${r.code}`);
    awaitUnits();
    if (cardsOf().find((t) => t.id === id)?.state === "Todo") break;
  }
  const card = cardsOf().find((t) => t.id === id);
  const steps = events("groom.step").filter((d) => d.card === id);
  return {
    id,
    failedTicks,
    writes: steps.filter((d) => d.step === "write").length,
    saves: steps.filter((d) => d.step === "save").length,
    description: card?.description ?? "",
    state: card?.state ?? "",
    verdict: lastVerdict(id),
  };
}

function plainRun(): never {
  const here1 = plainPhase("this", undefined, 8);
  const headed = (d: string): boolean =>
    /^## Goal$/m.test(d) && /^## Acceptance criteria$/m.test(d);
  check(!headed(PROSE.text), "the card of the run has no heading");
  check(
    headed(here1.description),
    "this tree: the saved text has `## Goal` and `## Acceptance criteria`",
  );
  check(here1.verdict === "PASS", `this tree: the stored text review is a PASS (${here1.verdict})`);
  check(readCriteria(here1.description).ok, "this tree: the parser reads the criteria");
  say(`this tree: the saved text:\n${here1.description}`);
  say(`this tree: the stored review verdict: ${here1.verdict}`);
  if (!installed) {
    const base = git(here, "merge-base", "HEAD", "origin/main").text;
    check(base !== "", `the base commit is ${base}`);
    if (base !== "") {
      const old = plainPhase("base", base, 8);
      check(old.failedTicks === 0, `base commit: every tick exits 0 (${old.failedTicks} failed)`);
      check(
        old.writes > 0,
        `base commit: the groom reached the writer (${old.writes} write steps)`,
      );
      check(old.saves === 0, `base commit: the groom saved no text (${old.saves} save steps)`);
      check(!headed(old.description), "base commit: no text with both headings is saved");
      check(old.description === PROSE.text, "base commit: the stored text is the plain card");
    }
  }
  return finish();
}
if (noHeadings) plainRun();
prepare(out);

const spent = { cost: 0, reviews: 0 };
let perTrial = 0;
for (const [n, c] of CARDS.entries()) {
  if (n > 0) {
    const estimate = perTrial;
    say(
      `measured cost of trial 1: USD ${perTrial.toFixed(4)}; estimate for trial 2: USD ${estimate.toFixed(4)}; total estimate: USD ${(spent.cost + estimate).toFixed(4)}`,
    );
    const fits = spent.cost + estimate <= BUDGET_USD && spent.reviews * 2 <= REVIEW_CAP;
    check(fits, `the total estimate fits USD ${BUDGET_USD} and ${REVIEW_CAP} reviews`);
    if (!fits) break;
  }
  const file = join(scratch, `card-${n + 1}.md`);
  writeFileSync(file, cardText(c));
  const made = sh(
    [
      devd,
      "card",
      "create",
      c.title,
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
  check(
    made.code === 0 && id !== "",
    `trial ${n + 1}: the CLI creates the card ${id} (exit ${made.code})`,
  );
  if (made.code !== 0) break;
  check(
    cardsOf().find((t) => t.id === id)?.state === "Backlog",
    `trial ${n + 1}: the card is in the Backlog`,
  );
  const stop = Date.now() + 14 * 60_000;
  let ticks = 0;
  while (Date.now() < stop) {
    // Enforce the caps before a tick can start a model call: the cost so far plus the dearest
    // call seen (USD 1 before any call is known) must fit, and a review must still be allowed.
    const before = groomOf(id);
    if (
      spent.cost + before.cost + dearestCall() > BUDGET_USD ||
      spent.reviews + before.reviews >= REVIEW_CAP
    ) {
      say("the budget or the review cap is reached; no new tick starts");
      break;
    }
    const r = sh([devd, "tick"], scratch, env, 150);
    ticks += 1;
    say(`trial ${n + 1}: devd tick ${ticks}: exit ${r.code}`);
    sh(["sleep", "5"], scratch);
    if (cardsOf().find((t) => t.id === id)?.state === "Todo") break;
  }
  awaitUnits();
  const g = groomOf(id);
  spent.cost += g.cost;
  spent.reviews += g.reviews;
  if (n === 0) perTrial = g.cost;
  say(
    `trial ${n + 1}: writer rounds ${g.writers}, reviews ${g.reviews}, cost USD ${g.cost.toFixed(4)}`,
  );
  const card = cardsOf().find((t) => t.id === id);
  check(card?.state === "Todo", `trial ${n + 1}: the card is in Todo (${card?.state})`);
  check(
    goalOf(card?.description ?? "") === c.goal,
    `trial ${n + 1}: the goal section is unchanged`,
  );
  const read = readCriteria(card?.description ?? "");
  check(read.ok && read.value.length > 0, `trial ${n + 1}: the parser reads the criteria`);
  const last = events("groom.state")
    .filter((d) => d.card === id)
    .at(-1);
  if (card?.state !== "Todo")
    say(`trial ${n + 1}: last findings: ${String(last?.findings ?? "").slice(0, 600)}`);
  for (const e of events("groom.step").filter((d) => d.card === id && num(d.cost_usd) > 0))
    say(
      `trial ${n + 1}: call ${String(e.step)}${e.verdict === undefined ? "" : ` ${String(e.verdict)}`}: ${num(e.input_tokens)} in, ${num(e.output_tokens)} out, USD ${num(e.cost_usd).toFixed(4)}`,
    );
  const verdict = lastVerdict(id);
  check(verdict === "PASS", `trial ${n + 1}: the last spec review is a PASS (${verdict})`);
}
say(`total cost USD ${spent.cost.toFixed(4)}; total reviews ${spent.reviews}`);
check(spent.cost <= BUDGET_USD, `the total cost is at most USD ${BUDGET_USD}`);
check(spent.reviews <= REVIEW_CAP, `the reviews are at most ${REVIEW_CAP}`);
finish();
