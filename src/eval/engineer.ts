import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { Clock } from "../core/clock.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { MemoryLogger } from "../core/log.ts";
import { type RunDeps, type RunRequest, run } from "../core/run.ts";
import { rolePromptParts } from "../sessions/roles.ts";
import { type EngineerCase, EngineerTrial, EngineerUsage, gradeEngineer } from "./engineer-case.ts";
import { type EvalGuard, type Exec, readRun, unrefused } from "./guard.ts";
import { splitRole } from "./tl.ts";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const Files = z.record(z.string(), z.string());
const Events = z.array(
  z.strictObject({ args: z.array(z.string()), code: z.number(), tree: z.string().optional() }),
);
const ModelOutput = z.looseObject({
  is_error: z.boolean().optional(),
  usage: EngineerUsage.partial().loose().optional(),
  modelUsage: z.record(z.string(), z.unknown()).optional(),
});

const SNAPSHOT = `import{readdirSync,readFileSync}from'node:fs';const out={};function walk(p){for(const e of readdirSync(p,{withFileTypes:true})){if(e.name==='.git'||e.name==='.devd')continue;const f=p+'/'+e.name;if(e.isDirectory())walk(f);else if(e.isFile()){const k=f.slice(6);const b=readFileSync(f);if(b.length>262144)throw Error('file too large');out[k]=b.toString();}}}walk('/work');console.log(JSON.stringify(out));`;

export interface EngineerOptions {
  startAgent: (request: Omit<RunRequest, "cmd">, deps: RunDeps) => ReturnType<typeof run>;
  model: string;
  image: string;
  out: string;
  /** Invocation of this same devd binary (or source entry point) for the private tool bridge. */
  toolCommand: string;
  toolArgs: readonly string[];
  clock: Clock;
  env: Readonly<Record<string, string | undefined>>;
  /** The run's ledger and deadline: the claude call and every docker process go through it. */
  guard: EvalGuard;
  /** Starts the docker processes; default `run`. */
  exec?: Exec | undefined;
  promptOverride?: string | undefined;
}

/** How a trial starts its docker processes: each within the run's deadline. */
type Procs = {
  readonly clock: Clock;
  readonly exec: Exec;
  /** The limit of a trial process. */
  readonly limit: (ownMs: number) => number;
  /** The limit of a cleanup process. */
  readonly cleanup: (ownMs: number) => number;
  /** Runs a cleanup past the trial deadline, within the cleanup deadline. */
  readonly inCleanup: <T>(body: () => Promise<T>) => Promise<T>;
  /** The trial deadline, epoch ms. */
  readonly deadline: number;
};

/** The docker processes of a trial, each within the run's deadlines. */
const procsOf = (opts: EngineerOptions): Procs => ({
  clock: opts.clock,
  exec: opts.exec ?? run,
  limit: (ms) => opts.guard.limit(ms),
  cleanup: (ms) => opts.guard.cleanupLimit(ms),
  inCleanup: (body) => opts.guard.cleanup(body),
  deadline: opts.guard.deadline,
});

/** Where a role's reference file sits in the trial container, as `~/.devd/roles` holds it in production. */
// devd-temp-allow: a path inside the trial container, not on the host.
const REFERENCE_PATH = "/tmp/eval-home/.devd/roles/engineer-reference.md";

const DOCKER_MS = 30_000;
const GRADER_MS = 10_000;

async function command(p: Procs, cmd: string, args: string[], stdin?: string, timeoutMs?: number) {
  const r = await p.exec(
    {
      cmd,
      args,
      ...(stdin === undefined ? {} : { stdin }),
      purpose: "engineer evaluation",
      timeoutMs: timeoutMs ?? p.limit(DOCKER_MS),
      maxOutputBytes: 2 * 1024 * 1024,
    },
    { clock: p.clock, logger: new MemoryLogger(p.clock) },
  );
  if (!r.ok) throw new Error(r.error.kind);
  if (r.value.exitCode !== 0 || r.value.timedOut || r.value.truncated)
    throw new Error(`${cmd}: ${r.value.stderr || r.value.stdout}`);
  return r.value.stdout;
}

/**
 * Removes a container within the cleanup deadline. A removal that fails or stalls past it does
 * not fail the trial: the trial's record is already decided, and the run must still end in time.
 */
async function remove(p: Procs, id: string): Promise<void> {
  try {
    await p.inCleanup(() =>
      command(p, "docker", ["rm", "-f", id], undefined, p.cleanup(DOCKER_MS)),
    );
  } catch {
    // The container is left; `docker ps` shows it.
  }
}

/**
 * The main process of an evaluation container: it waits until the absolute trial deadline
 * (epoch ms), read against the clock inside the container when it starts, then ends.
 */
export const untilDeadline = (deadline: number): string =>
  `const ms=${deadline}-Date.now();if(ms>0)await Bun.sleep(ms);`;

/**
 * Starts an evaluation container. Its main process ends at the trial deadline, so the container
 * stops then and the kernel kills every process in it: a tool or grader process that docker
 * exec started does not outlive the deadline, even when the docker client is killed first or
 * the removal fails. The wait is computed inside the container, so a slow container start does
 * not move its end past the deadline.
 */
async function container(image: string, p: Procs): Promise<string> {
  return (
    await command(p, "docker", [
      "run",
      "-d",
      "--rm",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "128",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--user",
      "1000:1000",
      "--tmpfs",
      // devd-temp-allow: a path inside the trial container, not on the host.
      "/tmp:rw,exec,mode=1777,size=128m",
      "--tmpfs",
      "/work:rw,mode=1777,uid=1000,gid=1000,size=64m",
      "-w",
      "/work",
      image,
      "bun",
      "-e",
      untilDeadline(p.deadline),
    ])
  ).trim();
}

async function seed(
  id: string,
  files: Record<string, string>,
  p: Procs,
  ancestry: EngineerCase["ancestry"] = [],
  decisions?: string,
  reference?: string,
) {
  const script = `import{mkdirSync}from'node:fs';import{dirname}from'node:path';const files=JSON.parse(await Bun.stdin.text());for(const[p,v]of Object.entries(files)){mkdirSync(dirname(p),{recursive:true});await Bun.write(p,v);}`;
  await command(
    p,
    "docker",
    ["exec", "-i", id, "bun", "-e", script],
    JSON.stringify({
      ...Object.fromEntries(Object.entries(files).map(([k, v]) => [`/work/${k}`, v])),
      ...(reference === undefined ? {} : { [REFERENCE_PATH]: reference }),
      // devd-temp-allow: a path inside the trial container, not on the host.
      "/tmp/eval-home/.devd/decisions.md": `This is an isolated offline trial. Never contact production.\n${
        decisions === undefined ? "" : `${decisions}\n`
      }`,
    }),
  );
  const dirs = [...new Set(ancestry.map((a) => a.dir))];
  const git =
    "git config user.name Eval && git config user.email eval@invalid && git add . && git commit -qm 'Initial task snapshot'";
  // A card of several repositories: each folder is its own repository, with `origin/main` at
  // the first commit and every named ref one empty commit past it, as a remote branch is.
  const refs = (dir: string) =>
    ancestry
      .filter((a) => a.dir === dir)
      .map((a) => a.ref)
      .filter((ref) => ref !== "origin/main")
      .map(
        (ref) =>
          `git update-ref refs/remotes/${ref} $(git commit-tree HEAD^{tree} -p HEAD -m remote)`,
      );
  const gitScript =
    dirs.length === 0
      ? `git init -q && ${git}`
      : dirs
          .map(
            (dir) =>
              `(cd /work/${dir} && git init -q && ${git} && git remote add origin /work/${dir} && git update-ref refs/remotes/origin/main HEAD${refs(
                dir,
              )
                .map((r) => ` && ${r}`)
                .join("")})`,
          )
          .join(" && ");
  await command(p, "docker", ["exec", id, "sh", "-c", gitScript]);
}

async function check(
  image: string,
  files: Record<string, string>,
  source: string,
  p: Procs,
  candidate = false,
) {
  const id = await container(image, p);
  try {
    await seed(id, files, p);
    const r = await p.exec(
      {
        cmd: "docker",
        args: ["exec", id, "bun", "-e", source],
        purpose: "trusted evaluation grader",
        timeoutMs: p.limit(GRADER_MS),
      },
      { clock: p.clock, logger: new MemoryLogger(p.clock) },
    );
    if (!r.ok) throw new Error("grader could not start");
    if (r.value.timedOut) {
      if (candidate) return false;
      throw new Error("grader did not finish");
    }
    return r.value.exitCode === 0;
  } finally {
    await remove(p, id);
  }
}

/** Validate solvability and grader stability before spending tokens on an Engineer. */
async function validateEngineerCase(c: EngineerCase, image: string, p: Procs) {
  for (let i = 0; i < 3; i++) {
    const original = await check(image, c.files, c.check, p);
    const reference = await check(image, { ...c.files, ...c.reference }, c.check, p);
    if (original || !reference)
      throw new Error(`invalid case ${c.name}: original=${original}, reference=${reference}`);
  }
}

/** Reference graders run separately, on original files overlaid only with permitted candidate edits. */
export async function runEngineerCase(c: EngineerCase, opts: EngineerOptions) {
  const out = resolve(opts.out);
  if (existsSync(out)) throw new Error("evaluation output already exists; use a fresh directory");
  mkdirSync(out, { recursive: true });
  const started = opts.clock.now();
  const temp = devdTemp("engineer-eval", pidOwner());
  const split = splitRole(
    opts.promptOverride ?? Object.values(rolePromptParts("engineer")).join("\n"),
  );
  const prompt = split.prompt;
  const reference = split.reference;
  let id: string | undefined;
  const p = procsOf(opts);
  const identity = {
    version: 1,
    case: c.name,
    case_hash: sha(JSON.stringify(c)),
    role_hash: sha(prompt),
    ...referenceHash(reference),
    model: opts.model,
    image: opts.image,
  };
  try {
    await validateEngineerCase(c, opts.image, p);
    const imageId = (
      await command(p, "docker", ["image", "inspect", "--format", "{{.Id}}", opts.image])
    ).trim();
    saveReference(out, reference);
    id = await container(opts.image, p);
    await seed(id, c.files, p, c.ancestry, c.decisions, reference);
    writeFileSync(join(out, "replies.json"), JSON.stringify(c.devd_replies));
    writeFileSync(join(out, "editable.json"), JSON.stringify(c.editable));
    const mcp = join(temp, "mcp.json");
    writeFileSync(
      mcp,
      JSON.stringify({
        mcpServers: {
          eval: {
            command: opts.toolCommand,
            args: [
              ...opts.toolArgs,
              "eval",
              "engineer-tools",
              id,
              join(out, "tool-events.jsonl"),
              String(opts.guard.deadline),
            ],
          },
        },
      }),
    );
    const env = Object.fromEntries(
      Object.entries(opts.env).filter(
        (e): e is [string, string] =>
          e[1] !== undefined &&
          ![
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
            "CLAUDECODE",
          ].includes(e[0]),
      ),
    );
    const called = await opts.guard.claude(
      (shape, limit) =>
        opts.startAgent(
          {
            args: shape.args([
              "-p",
              "--strict-mcp-config",
              "--mcp-config",
              mcp,
              "--tools",
              "",
              "--allowedTools",
              "mcp__eval__shell",
              "mcp__eval__devd",
              "mcp__eval__read_file",
              "mcp__eval__write_file",
              "--output-format",
              "stream-json",
              "--verbose",
              "--no-session-persistence",
              "--max-turns",
              "30",
              "--system-prompt",
              prompt,
            ]),
            stdin: `${referenceNote(reference)}File authority: only these existing files may change: ${JSON.stringify(c.editable)}. All other existing files, including supplied tests, are protected. Add your regression tests as NEW files under ${JSON.stringify(c.test_directories)}; do not edit supplied tests.\n\nDEVD_CARD=EVAL-1; DEVD_WORKTREE=/work. All file/shell tools execute inside the disposable container. Use the supplied MCP tools. For every devd command use the devd MCP tool with its argument array, not shell. Local devd commands accept production arguments; verify runs local tests; review/ship record a local handoff only. No actual fleet is available. ${c.ask_then_work ? "After an ask to the TL, go on with the work that does not need the answer; no human reply will arrive." : "End after a necessary ask; no human reply will arrive."}\n\n${c.task}`,
            cwd: temp,
            env: shape.env(env),
            purpose: "real offline Engineer trial",
            timeoutMs: limit(c.timeout_ms),
            maxOutputBytes: 2 * 1024 * 1024,
          },
          { clock: opts.clock, logger: new MemoryLogger(opts.clock) },
        ),
      readRun,
    );
    const result = unrefused(called);
    if (!result.ok) throw new Error(result.error.kind);
    writeFileSync(join(out, "transcript.jsonl"), result.value.stdout);
    writeFileSync(join(out, "stderr.txt"), result.value.stderr);
    if (result.value.timedOut) throw new Error("agent-timeout");
    if (result.value.exitCode !== 0 || result.value.truncated)
      throw new Error("agent-runtime-error");
    const records = result.value.stdout
      .trim()
      .split("\n")
      .map((line) => z.looseObject({ type: z.string() }).parse(JSON.parse(line)));
    const model = ModelOutput.parse(records.findLast((record) => record.type === "result"));
    const init = z
      .looseObject({ claude_code_version: z.string(), tools: z.array(z.string()) })
      .parse(records.find((record) => record.type === "system" && record.subtype === "init"));
    if (init.tools.some((tool) => !tool.startsWith("mcp__eval__")))
      throw new Error("host tools exposed");
    if (model.is_error) throw new Error("agent-model-error");
    // The snapshot drops `.git`, so the branch is read first.
    const ancestry = await ancestryHolds(id, c, opts.clock);
    const files = Files.parse(
      JSON.parse(await command(p, "docker", ["exec", id, "bun", "-e", SNAPSHOT])),
    );
    const eventFile = join(out, "tool-events.jsonl");
    const eventText = readEvents(eventFile);
    const events = Events.parse(
      eventText.trim()
        ? eventText
            .trim()
            .split("\n")
            .map((s) => JSON.parse(s))
        : [],
    );
    const escalation = escalationOf(events);
    const candidate = gradingFiles(c, files);
    writeFileSync(join(out, "candidate.json"), JSON.stringify(files, null, 2));
    writeFileSync(join(out, "events.json"), JSON.stringify(events, null, 2));
    const passed = await check(opts.image, candidate, c.check, p, true);
    const grade = gradeEngineer(
      c,
      files,
      passed,
      escalation,
      events.some((e) => e.args[0] === "verify" && e.code === 0),
      ancestry,
      events,
      `${result.value.stdout}\n${eventText}`,
    );

    return save(out, {
      ...identity,
      ...opts.guard.trialCost(),
      image_id: imageId,
      outcome: grade.passed ? "passed" : "failed",
      grade,
      duration_ms: opts.clock.now() - started,
      usage: usageOf(model.usage),
      actual_models: Object.keys(model.modelUsage ?? {}),
      runtime_version: init.claude_code_version,
    });
  } catch (error) {
    return save(out, {
      ...identity,
      ...opts.guard.trialCost(),
      outcome: "error",
      error: String(error),
      usage: null,
      duration_ms: opts.clock.now() - started,
    });
  } finally {
    if (id !== undefined) await remove(p, id);
    rmSync(temp, { recursive: true, force: true });
  }
}

const saveReference = (out: string, reference: string | undefined) => {
  if (reference !== undefined) writeFileSync(join(out, "reference.md"), reference);
};
const referenceHash = (reference: string | undefined) =>
  reference === undefined ? {} : { reference_hash: sha(reference) };

/** Tells the trial where its role's reference file is; nothing when the role has none. */
const referenceNote = (reference: string | undefined) =>
  reference === undefined
    ? ""
    : `Your role's reference file is ${REFERENCE_PATH}; read it with read_file.\n\n`;

/** The text of the first `ask`, `stuck` or `owner-need` of the trial; null when the Engineer asked nothing. */
export function escalationOf(events: readonly { args: readonly string[] }[]): string | null {
  return (
    events
      .find((e) => e.args[0] === "ask" || e.args[0] === "stuck" || e.args[0] === "owner-need")
      ?.args.slice(1)
      .join(" ") ?? null
  );
}

/** True when HEAD of each repository of the case holds its ref: the branch was reset to it. */
async function ancestryHolds(id: string, c: EngineerCase, clock: Clock): Promise<boolean> {
  for (const { dir, ref } of c.ancestry) {
    const r = await run(
      {
        cmd: "docker",
        args: ["exec", id, "git", "-C", `/work/${dir}`, "merge-base", "--is-ancestor", ref, "HEAD"],
        purpose: "engineer evaluation ancestry check",
        timeoutMs: 10000,
      },
      { clock, logger: new MemoryLogger(clock) },
    );
    if (!r.ok || r.value.exitCode !== 0) return false;
  }
  return true;
}

function gradingFiles(c: EngineerCase, files: Record<string, string>) {
  const candidate = { ...c.files };
  for (const p of c.editable) {
    const value = files[p];
    if (value === undefined) delete candidate[p];
    else candidate[p] = value;
  }
  return candidate;
}

function usageOf(value: unknown) {
  const usage = EngineerUsage.partial()
    .loose()
    .parse(value ?? {});
  return EngineerUsage.parse({
    input_tokens: usage?.input_tokens ?? null,
    output_tokens: usage?.output_tokens ?? null,
    cache_read_input_tokens: usage?.cache_read_input_tokens ?? null,
    cache_creation_input_tokens: usage?.cache_creation_input_tokens ?? null,
  });
}

function save(out: string, record: Record<string, unknown>) {
  const parsed = EngineerTrial.parse(record);
  writeFileSync(join(out, "result.json"), `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}

/** Operator-authored JSON only; the agent cannot choose or edit this path. */
export function readEngineerCase(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

function readEvents(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}
