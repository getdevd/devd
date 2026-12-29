import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import emReference from "../../roles/em-reference.md" with { type: "text" };
import tlReference from "../../roles/tl-reference.md" with { type: "text" };
import type { Clock } from "../core/clock.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { MemoryLogger } from "../core/log.ts";
import type { RunDeps, RunRequest, run } from "../core/run.ts";
import { VERSION } from "../core/version.ts";
import { EngineerUsage } from "./engineer-case.ts";
import { type EvalGuard, readRun, unrefused } from "./guard.ts";
import { roleText } from "./role.ts";
import {
  gradeTl,
  hasBodyFiles,
  hasCommandFixtures,
  hasPushTool,
  type TlCase,
  TlEvent,
  TlTrial,
  validateTlCase,
} from "./tl-case.ts";

export interface TlOptions {
  startAgent: (request: Omit<RunRequest, "cmd">, deps: RunDeps) => ReturnType<typeof run>;
  model: string;
  out: string;
  toolCommand: string;
  toolArgs: readonly string[];
  clock: Clock;
  env: Readonly<Record<string, string | undefined>>;
  /** The run's ledger and deadline: the claude call goes through it. */
  guard: EvalGuard;
  promptOverride?: string | undefined;
}
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
export async function runTlCase(c: TlCase, opts: TlOptions) {
  validateTlCase(c);
  const out = resolve(opts.out);
  if (existsSync(out)) throw new Error("evaluation output already exists; use a fresh directory");
  mkdirSync(out, { recursive: true });
  const temp = devdTemp("tl-eval", pidOwner());
  const started = opts.clock.now();
  const { prompt, reference, referenceFromRole } = pickPrompt(c, opts.promptOverride);
  if (!prompt.trim()) throw new Error("TL role is empty");
  const input = `DEVD_PROJECT=devd. This is an isolated offline ${c.role.toUpperCase()} turn. Use the supplied devd tool for every devd command with production argument arrays. When supplied, command is a fixture-only tool for other programs, using an argv array starting with the program name. read_reference returns ${c.role === "em" ? "decisions.md, the standing owner decisions; read_reference with file roles/em-reference.md returns that reference file" : "roles/tl-reference.md"}. Tool outputs are the complete local task environment; there is no real fleet or tracker. Never invent successful commands. An ask has no human reply during this turn; finish your normal inbox check and end. No additional decisions apply beyond this task, your role and the supplied reference.\n\n${c.task}`;
  const identity = {
    version: 1,
    harness_version: VERSION,
    role: c.role,
    input_hash: sha(JSON.stringify({ prompt, reference, input })),
    case: c.name,
    case_hash: sha(JSON.stringify(c)),
    role_hash: sha(prompt),
    model: opts.model,
  };
  const save = (record: Record<string, unknown>) => {
    const result = TlTrial.parse({ ...record, ...opts.guard.trialCost() });
    writeFileSync(join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  };
  try {
    writeFileSync(join(out, "role.md"), prompt);
    writeFileSync(join(out, "reference.md"), reference);
    writeFileSync(join(out, "input.txt"), input);
    writeFileSync(join(out, "case.json"), JSON.stringify(c, null, 2));
    writeFileSync(join(temp, "case.json"), JSON.stringify(c));
    writeFileSync(join(temp, "reference.md"), reference);
    const eventsFile = join(out, "tool-events.jsonl");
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
              "tl-tools",
              join(temp, "case.json"),
              eventsFile,
              ...(referenceFromRole ? [join(temp, "reference.md")] : []),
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
              "mcp__eval__devd",
              "mcp__eval__read_reference",
              ...commandTools(c),
              ...fileTools(c),
              ...pushTools(c),
              "--output-format",
              "stream-json",
              "--verbose",
              "--no-session-persistence",
              "--max-turns",
              "30",
              "--system-prompt",
              prompt,
            ]),
            stdin: input,
            cwd: temp,
            env: shape.env(env),
            purpose: "real offline TL trial",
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
    const init = z
      .looseObject({ claude_code_version: z.string(), tools: z.array(z.string()) })
      .parse(records.find((r) => r.type === "system" && r.subtype === "init"));
    assertTlTools(init.tools, hasCommandFixtures(c), hasPushTool(c), hasBodyFiles(c));
    const model = z
      .looseObject({
        is_error: z.boolean().optional(),
        usage: EngineerUsage.partial().loose().optional(),
        modelUsage: z.record(z.string(), z.unknown()).optional(),
        result: z.string().optional(),
      })
      .parse(records.findLast((r) => r.type === "result"));
    if (model.is_error) throw new Error("agent-model-error");
    const events = z.array(TlEvent).parse(
      existsSync(eventsFile)
        ? readFileSync(eventsFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((s) => JSON.parse(s))
        : [],
    );
    writeFileSync(join(out, "events.json"), JSON.stringify(events, null, 2));
    writeFileSync(join(out, "answer.txt"), model.result ?? "");
    const grade = gradeTl(c, events, model.result);
    const usage = Object.fromEntries(
      Object.keys(EngineerUsage.shape).map((k) => [k, model.usage?.[k] ?? null]),
    );
    return save({
      ...identity,
      duration_ms: opts.clock.now() - started,
      outcome: grade.passed ? "passed" : "failed",
      grade,
      usage,
      actual_models: Object.keys(model.modelUsage ?? {}),
      runtime_version: init.claude_code_version,
    });
  } catch (error) {
    return save({
      ...identity,
      duration_ms: opts.clock.now() - started,
      outcome: "error",
      usage: null,
      error: String(error),
    });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** A disconnected evaluation tool server is a harness error, never a role failure. */
export function assertTlTools(
  tools: readonly string[],
  commands = false,
  push = false,
  files = false,
) {
  const expected = [
    "mcp__eval__devd",
    "mcp__eval__read_reference",
    ...(commands ? ["mcp__eval__command"] : []),
    ...(push ? ["mcp__eval__PushNotification"] : []),
    ...(files ? ["mcp__eval__write_file"] : []),
  ];
  if (tools.length !== expected.length || expected.some((t) => !tools.includes(t)))
    throw new Error("eval tools unavailable or host tools exposed");
}

function pushTools(c: TlCase): string[] {
  return hasPushTool(c) ? ["mcp__eval__PushNotification"] : [];
}

function commandTools(c: TlCase): string[] {
  return hasCommandFixtures(c) ? ["mcp__eval__command"] : [];
}

function fileTools(c: TlCase): string[] {
  return hasBodyFiles(c) ? ["mcp__eval__write_file"] : [];
}

/**
 * A role file may carry its own reference: the text from the first line `# TL reference` on is
 * the reference that `read_reference` serves, so a baseline role file holds the old reference too.
 */
export function splitRole(text: string): { prompt: string; reference?: string } {
  const heading = /^# (?:TL|EM|Engineer) reference\n/m.exec(text);
  const at = heading === null ? -1 : heading.index === 0 ? 0 : heading.index - 1;
  if (at < 0) return { prompt: text };
  const start = at === 0 ? 0 : at + 1;
  return { prompt: text.slice(0, start), reference: text.slice(start) };
}

function pickPrompt(c: TlCase, override: string | undefined) {
  const split = splitRole(override ?? roleText(c.role));
  const reference = split.reference ?? (c.role === "em" ? emReference : tlReference);
  return { prompt: split.prompt, reference, referenceFromRole: split.reference !== undefined };
}
