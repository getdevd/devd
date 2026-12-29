import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { z } from "zod";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { MemoryLogger } from "../core/log.ts";
import { describeRunError, run } from "../core/run.ts";
import {
  checksOf,
  gradeRoadmap,
  ReplayCase,
  ReplayCaseError,
  type ReplayPorts,
  RoadmapCase,
  type RoadmapOutput,
  replayGrade,
  validateRoadmapCase,
  verbOf,
} from "../eval/roadmap-case.ts";
import { roleFileArgs, startEngineerEval } from "../sessions/claude/eval.ts";
import { markArgs } from "../sessions/worktree.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

/** Exit code of a case that cannot be graded: a setup failure, a bad case, a missing login. */
const EXIT_CASE = 2;
const SEP = "\x1f";

/** The prompt of a run: the transcript, and `files only` when the case says so. */
function promptText(c: RoadmapCase, repos: readonly Placed[] = []): string {
  const where =
    repos.length === 0
      ? []
      : [
          `The repos of this project are these scratch folders, each at its base commit:\n${repos
            .map((r) => `- ${r.name}: ${r.dir}`)
            .join("\n")}`,
        ];
  return [...where, c.transcript, ...(c.files_only ? ["files only"] : [])].join("\n\n");
}

/** Writes the `devd` shim: it logs each call and answers from the case's replies, in order. */
function writeShim(dir: string, c: RoadmapCase): void {
  const replies = join(dir, "replies");
  mkdirSync(replies, { recursive: true });
  for (const [verb, list] of Object.entries(c.devd_replies)) {
    const key = verb.replace(/\s+/g, "_");
    for (const [i, r] of list.entries()) {
      writeFileSync(join(replies, `${key}.${i}.out`), r.output);
      writeFileSync(join(replies, `${key}.${i}.code`), String(r.code));
    }
  }
  const script = `#!/usr/bin/env bash
dir=${JSON.stringify(dir)}
log="$dir/calls.log"
args=""
for a in "$@"; do args+="$a${SEP}"; done
printf '%s\\n' "\${args%${SEP}}" >>"$log"
verb=$1
case $1 in card|review) verb="$1_$2";; esac
n=0
[ -f "$dir/count.$verb" ] && n=$(cat "$dir/count.$verb")
echo $((n + 1)) >"$dir/count.$verb"
i=$n
while [ "$i" -gt 0 ] && [ ! -f "$dir/replies/$verb.$i.out" ]; do i=$((i - 1)); done
if [ -f "$dir/replies/$verb.$i.out" ]; then
  cat "$dir/replies/$verb.$i.out"
  exit "$(cat "$dir/replies/$verb.$i.code")"
fi
exit 0
`;
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "devd"), script);
  chmodSync(join(dir, "bin", "devd"), 0o755);
}

/** The calls the shim logged, one argv each. */
function readCalls(dir: string): string[][] {
  const file = join(dir, "calls.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => l.split(SEP))
    .filter((a) => a[0] !== "hook");
}

/** The files a run wrote under `dir`, as card files. */
function cardFilesIn(dir: string): { file: string; text: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && /\.(md|txt)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name))
    .filter(
      (f) =>
        !f.includes("/shim/") &&
        !f.includes("/roadmap-cards/checks/") &&
        !relative(dir, f).startsWith("work/") &&
        !relative(dir, f).startsWith("repos/"),
    )
    .sort()
    .map((file) => ({ file, text: readFileSync(file, "utf8") }));
}

function stringEnv(env: CliDeps["env"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

type ClaudeRun = {
  output: RoadmapOutput;
  timedOut: boolean;
  /** True when claude stopped at the turn cap of the run. */
  capped: boolean;
  code: number | null;
  scratch: string;
};

/** The turn cap of a replay run: a run that reaches it is a failed run, not a pass. */
const REPLAY_MAX_TURNS = 40;

/** A repo to seed: its name, its clone and its base commit. */
type Seed = {
  readonly name: string;
  readonly clone: string;
  readonly commit: string;
  /** The case's setup command of this repo; it runs once in the skill's worktree. */
  readonly setup?: readonly string[];
};
/** A seeded repo: the scratch worktree the skill sees. */
type Placed = { readonly name: string; readonly dir: string };

/** The mark owner of an eval worktree: it has no card, so the cleanup never removes it by a card rule. */
const EVAL_OWNER = "role-eval";

/** Adds the skill's scratch worktree of each seed and runs its setup. The first is `work`. */
async function placeSeeds(
  root: string,
  work: string,
  seeds: readonly Seed[],
  timeLeft: () => number,
  deps: CliDeps,
): Promise<Placed[]> {
  const placed: Placed[] = [];
  if (seeds.length === 0) mkdirSync(work);
  for (const [i, seed] of seeds.entries()) {
    const dir = i === 0 ? work : join(root, "repos", seed.name);
    const add = await run(
      {
        cmd: "git",
        args: ["-C", seed.clone, "worktree", "add", "--detach", dir, seed.commit],
        purpose: "eval roadmap-replay: git worktree add for the skill",
        timeoutMs: 60_000,
      },
      { clock: deps.clock, logger: new MemoryLogger(deps.clock) },
    );
    if (!add.ok || add.value.exitCode !== 0)
      throw new Error(`git worktree add for the skill failed in ${seed.name}`);
    const marked = await run(
      {
        cmd: "git",
        args: ["-C", dir, ...markArgs(EVAL_OWNER)],
        purpose: "eval roadmap-replay: mark the worktree",
        timeoutMs: 60_000,
      },
      { clock: deps.clock, logger: new MemoryLogger(deps.clock) },
    );
    if (!marked.ok || marked.value.exitCode !== 0)
      throw new Error(`marking the worktree failed in ${seed.name}`);
    await seedSetup(seed, dir, timeLeft, deps);
    placed.push({ name: seed.name, dir });
  }
  return placed;
}

/** Runs `claude -p` with the role file on one prompt, in a scratch directory with the devd shim on PATH. */
async function runSkill(
  c: RoadmapCase,
  roleFile: string,
  deps: CliDeps,
  seeds: readonly Seed[] = [],
  maxTurns?: number,
  timeLeft: () => number = () => Number.POSITIVE_INFINITY,
): Promise<ClaudeRun> {
  const root = devdTemp("roadmap-eval", pidOwner());
  const work = join(root, "work");
  const cardsTmp = join(root, "tmp");
  mkdirSync(cardsTmp);
  // The first repo is the working folder, as real use finds it with `git rev-parse`; the others
  // sit beside it. Every folder is a scratch worktree: no path of a real clone reaches the skill.
  let placed: Placed[];
  let left: number;
  try {
    placed = await placeSeeds(root, work, seeds, timeLeft, deps);
    // Setup time counts in the run limit: the agent gets only what is left of it.
    left = msLeft(timeLeft);
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
  writeShim(join(root, "shim"), c);
  const res = await (deps.evalAgent ?? startEngineerEval)(
    {
      args: [
        "-p",
        ...roleFileArgs(resolve(roleFile)),
        "--allowedTools",
        "Bash,Write,Edit,Read",
        ...(maxTurns === undefined ? [] : ["--max-turns", String(maxTurns)]),
      ],
      stdin: promptText(c, placed),
      purpose: `eval roadmap ${c.name}`,
      timeoutMs: Math.min(c.timeout_ms, left),
      cwd: work,
      env: {
        ...stringEnv(deps.env),
        PATH: `${join(root, "shim", "bin")}:${deps.env.PATH ?? ""}`,
        TMPDIR: cardsTmp,
      },
    },
    { clock: deps.clock, logger: new MemoryLogger(deps.clock) },
  );
  const out = res.ok ? res.value : undefined;
  return {
    output: {
      cards: cardFilesIn(root),
      calls: readCalls(join(root, "shim")),
      message: out?.stdout ?? "",
    },
    timedOut: out?.timedOut ?? false,
    capped: maxTurns !== undefined && /reached max turns/i.test(`${out?.stdout}\n${out?.stderr}`),
    code: out?.exitCode ?? null,
    scratch: root,
  };
}

export async function evalRoadmapCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    { case: { type: "string" }, "role-file": { type: "string" } },
    z.strictObject({ case: z.string(), "role-file": z.string() }),
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err("usage: devd eval roadmap --case <file> --role-file <file>\n");
    return EXIT_USAGE;
  }
  const f = parsed.value.flags;
  let c: RoadmapCase;
  try {
    c = RoadmapCase.parse(JSON.parse(readFileSync(f.case, "utf8")));
    validateRoadmapCase(c);
  } catch (e) {
    deps.err(`devd eval roadmap: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_CASE;
  }
  const started = deps.clock.now();
  const r = await runSkill(c, f["role-file"], deps);
  rmSync(r.scratch, { recursive: true, force: true });
  const findings = r.timedOut ? ["the run reached its time limit"] : gradeRoadmap(c, r.output);
  deps.out(
    `${JSON.stringify({
      case: c.name,
      outcome: findings.length === 0 ? "passed" : "failed",
      findings,
      calls: r.output.calls.map(verbOf),
      cards: r.output.cards.map((x) => x.file),
      duration_ms: deps.clock.now() - started,
    })}\n`,
  );
  return findings.length === 0 ? EXIT_OK : EXIT_FAIL;
}

/** The error text of a setup command that did not pass, or undefined when it passed. */
function setupFailure(argv: string[], s: Awaited<ReturnType<typeof run>>): string | undefined {
  const said = `setup command failed: ${argv.join(" ")}`;
  if (!s.ok) return `${said}; it did not start: ${describeRunError(s.error)}`;
  if (!s.value.timedOut && s.value.exitCode === 0) return undefined;
  const how = s.value.timedOut ? "timed out" : `exit ${s.value.exitCode}`;
  const tail = s.value.stderr
    .replace(/\r?\n$/, "")
    .split("\n")
    .slice(-20)
    .join("\n");
  return `${said}; ${how}; stderr tail: ${tail}`;
}

/** The whole milliseconds left of the run limit; none left is the deadline error. */
function msLeft(timeLeft: () => number): number {
  const left = Math.floor(timeLeft());
  if (left <= 0) throw new Error(DEADLINE);
  return left;
}

/** Runs the case's setup of one repo in `dir`; a failure throws the setup error text. */
async function runSetup(
  setup: readonly string[],
  dir: string,
  timeLeft: () => number,
  deps: Pick<CliDeps, "clock">,
): Promise<void> {
  const [cmd, ...rest] = setup;
  if (cmd === undefined) return;
  const left = msLeft(timeLeft);
  const s = await run(
    { cmd, args: rest, cwd: dir, purpose: "eval roadmap-replay: setup", timeoutMs: left },
    { clock: deps.clock, logger: new MemoryLogger(deps.clock) },
  );
  const why = setupFailure([cmd, ...rest], s);
  if (why !== undefined) throw new Error(why);
}

/** Runs a seed's setup in the skill's worktree; a failure ends the case as a grader setup does. */
async function seedSetup(
  seed: Seed,
  dir: string,
  timeLeft: () => number,
  deps: Pick<CliDeps, "clock">,
): Promise<void> {
  try {
    await runSetup(seed.setup ?? [], dir, timeLeft, deps);
  } catch (e) {
    throw new ReplayCaseError(
      `setup of ${seed.name} failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Ports of the real machine for the replay: git worktrees, the case's setup, a shell. */
export function realPorts(
  checkFiles: string,
  root: string,
  deps: Pick<CliDeps, "clock">,
  timeLeft: () => number,
): ReplayPorts {
  const logger = new MemoryLogger(deps.clock);
  const sh = (cmd: string, args: string[], cwd: string, purpose: string) => {
    const left = Math.floor(timeLeft());
    if (left <= 0) throw new Error(DEADLINE);
    return run({ cmd, args, cwd, purpose, timeoutMs: left }, { clock: deps.clock, logger });
  };
  let n = 0;
  return {
    prepare: async (repo, commit) => {
      n += 1;
      const dir = join(root, `${repo.name}-${n}`);
      const add = await sh(
        "git",
        ["-C", repo.clone, "worktree", "add", "--detach", dir, commit],
        root,
        "eval roadmap-replay: git worktree add",
      );
      if (!add.ok || add.value.exitCode !== 0) throw new Error(`git worktree add ${commit} failed`);
      const marked = await sh(
        "git",
        ["-C", dir, ...markArgs(EVAL_OWNER)],
        root,
        "eval roadmap-replay: mark the worktree",
      );
      if (!marked.ok || marked.value.exitCode !== 0) throw new Error(`marking ${dir} failed`);
      if (existsSync(checkFiles)) cpSync(checkFiles, join(dir, "checks"), { recursive: true });
      await runSetup(repo.setup, dir, timeLeft, deps);
      return dir;
    },
    exec: async (dir, command) => {
      const r = await sh("bash", ["-c", command], dir, "eval roadmap-replay: check");
      return r.ok && !r.value.timedOut ? (r.value.exitCode ?? 1) : 1;
    },
    exists: async (dir, command) => {
      const word = command.trim().split(/\s+/)[0] ?? "";
      const r = await sh(
        "bash",
        ["-c", `command -v -- "$1" >/dev/null || [ -e "$1" ]`, "_", word],
        dir,
        "eval roadmap-replay: exists",
      );
      return r.ok && r.value.exitCode === 0;
    },
  };
}

const REPLAY_LIMIT_MS = 600_000;
const DEADLINE = "the run reached 10 minutes";
const CAPPED = `the run reached ${REPLAY_MAX_TURNS} turns`;

/** The result of a replay case that threw: past the deadline it fails; a bad case is exit 2. */
function replayFailure(e: unknown, file: string, expired: boolean) {
  const late = expired || (e instanceof Error && e.message.includes(DEADLINE));
  const bad = e instanceof ReplayCaseError || e instanceof z.ZodError || e instanceof SyntaxError;
  const error = late ? DEADLINE : e instanceof Error ? e.message : String(e);
  return { result: { case: basename(file), error }, code: bad && !late ? EXIT_CASE : EXIT_FAIL };
}

/** Runs one replay case: the skill on its brief, then the grade. The exit code is its own. */
async function replayOne(
  file: string,
  roleFile: string,
  deps: CliDeps,
  started: number,
): Promise<{ result: unknown; code: number }> {
  const left = () => REPLAY_LIMIT_MS - (deps.clock.now() - started);
  const root = devdTemp("roadmap-replay", pidOwner());
  let scratch = root;
  let clones: string[] = [];
  try {
    const c = ReplayCase.parse(JSON.parse(readFileSync(file, "utf8")));
    clones = c.repos.map((r) => r.clone);
    const rc = RoadmapCase.parse({
      version: 1,
      name: c.name,
      transcript: c.brief,
      files_only: true,
      expect: { cards: 1 },
      reference: { cards: [] },
      timeout_ms: Math.max(1000, Math.min(left(), 600000)),
    });
    const seeds = c.repos.map((r) => ({
      name: r.name,
      clone: r.clone,
      commit: r.base,
      setup: r.setup,
    }));
    const skill = await runSkill(rc, roleFile, deps, seeds, REPLAY_MAX_TURNS, left);
    scratch = skill.scratch;
    if (skill.timedOut || left() <= 0) throw new Error(DEADLINE);
    if (skill.capped) throw new Error(CAPPED);
    const checks = skill.output.cards.flatMap((x) => checksOf(x.text));
    const ports = realPorts(join(skill.scratch, "roadmap-cards", "checks"), root, deps, left);
    const graded = await replayGrade(c, checks, ports);
    if (left() <= 0) throw new Error(DEADLINE);
    return { result: { case: c.name, ...graded }, code: graded.passed ? EXIT_OK : EXIT_FAIL };
  } catch (e) {
    return replayFailure(e, file, left() <= 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
    for (const clone of clones)
      await run(
        {
          cmd: "git",
          args: ["-C", clone, "worktree", "prune"],
          purpose: "eval roadmap-replay: git worktree prune",
          timeoutMs: 30_000,
        },
        { clock: deps.clock, logger: new MemoryLogger(deps.clock) },
      );
  }
}

export async function evalRoadmapReplayCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const parsed = parseCommand(
    args,
    {
      set: { type: "string" },
      "role-file": { type: "string" },
      case: { type: "string" },
      home: { type: "string" },
    },
    z.strictObject({
      set: z.string(),
      "role-file": z.string(),
      case: z.string().optional(),
      home: z.string().optional(),
    }),
    z.tuple([]),
  );
  if (!parsed.ok) {
    deps.err("usage: devd eval roadmap-replay --set <id> --role-file <file> [--case <name>]\n");
    return EXIT_USAGE;
  }
  const f = parsed.value.flags;
  const home = f.home ?? deps.env.DEVD_HOME ?? join(deps.env.HOME ?? "", ".devd");
  const setDir = join(home, "evals", "roadmap-replay", basename(f.set));
  const names = existsSync(join(setDir, "cases"))
    ? readdirSync(join(setDir, "cases")).filter((n) => n.endsWith(".json"))
    : [];
  const files = names.filter((n) => f.case === undefined || n === `${f.case}.json`);
  if (files.length === 0) {
    deps.err(`devd eval roadmap-replay: no case in ${setDir}/cases\n`);
    return EXIT_CASE;
  }
  const started = deps.clock.now();
  const results: unknown[] = [];
  let code = EXIT_OK;
  for (const file of files) {
    const one = await replayOne(join(setDir, "cases", file), f["role-file"], deps, started);
    results.push(one.result);
    code = Math.max(code, one.code);
  }
  const resultFile = join(setDir, "results", `${started}.json`);
  mkdirSync(join(setDir, "results"), { recursive: true });
  writeFileSync(resultFile, `${JSON.stringify({ set: basename(f.set), results }, null, 2)}\n`);
  deps.out(`${JSON.stringify({ set: basename(f.set), results, result_file: resultFile })}\n`);
  return code;
}
