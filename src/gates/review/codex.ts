import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Cancel, Clock } from "../../core/clock.ts";
import { devdTemp, pidOwner } from "../../core/devd-temp.ts";
import type { Logger, LogRecord } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
} from "../../core/run.ts";
import {
  agentMessage,
  describeForbidden,
  forbiddenCall,
  readCodexEvents,
  startedCommand,
} from "./codex-events.ts";
import { insideRoot, type ShellRead, shellRead } from "./codex-reads.ts";
import {
  callLimitMs,
  type ForbiddenCall,
  LATEST_MODEL,
  type ReviewerError,
  type ReviewerFactory,
  type ReviewerReply,
  shaped,
} from "./reviewer.ts";
import { parseVerdict } from "./verdict.ts";

const REVIEW_TIMEOUT_MS = 15 * 60_000;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
/** After a forbidden call, the group gets SIGTERM at once and SIGKILL this long after. */
const FORCE_KILL_MS = 10_000;
const GROUP_POLL_MS = 100;
/** How much of a rejected command line the failure record keeps. */
const MAX_COMMAND_CHARS = 200;

/** The line added to the second prompt after a rejected shell command. */
const retryNote = (command: string): string =>
  `Your previous command was refused and ended the call: ${command.slice(0, MAX_COMMAND_CHARS)}\nRun only one plain read at a time: cat, head, tail, sed -n 'N,Mp', rg, grep, ls, find, wc, nl. Use no pipe, redirect, glob or variable, no flag that writes or follows links, and name only paths inside the working directory.`;

/** Starts a process. `run` in production; a test passes a fake. */
export type StartProcess = (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;

/** Keep the Codex executable start inside this boundary for both one-shot callers. */
export const startCodex = (
  req: Omit<RunRequest, "cmd">,
  deps: RunDeps,
  start: StartProcess = run,
) => start({ ...req, cmd: "codex" }, deps);

/** The log record of one permitted read. */
const readRecord = (read: ShellRead): LogRecord => ({
  kind: "review_tool_call",
  tool: "codex",
  ...read,
});

/** What the call sends and where it runs: the checkout when given, else the empty directory. */
function callShape(prompt: string, checkout: string | undefined, dir: string, logger: Logger) {
  if (checkout === undefined) return { root: dir, stdin: prompt, reads: false, onRead: null };
  const onRead = (read: ShellRead) => logger.log(readRecord(read));
  return { root: checkout, stdin: `${prompt}\n\n${CODEX_READ_NOTE}`, reads: true, onRead };
}

/**
 * Codex has no Read, Grep or Glob tool: its read tool is the shell, which the read-only sandbox
 * keeps from writing. The checkout prompt names the file tools, so this says what stands in for them.
 */
const CODEX_READ_NOTE =
  "For this review, your file tools are plain read-only shell commands: cat, head, tail, sed -n 'N,Mp', rg, grep, ls, find, wc, nl. Give one command at a time, with no pipe, redirect, glob or variable, and name only paths inside the working directory. Any other command ends the review with no verdict. This replaces any instruction to run no command.";

/** The `codex exec` arguments. `latest` passes no model, so the tool uses its own default. */
function codexArgs(dir: string, model: string, schemaPath?: string, reads = false): string[] {
  const modelArgs = model === LATEST_MODEL ? [] : ["-m", model];
  return [
    "exec",
    "--json",
    "-s",
    "read-only",
    "--ephemeral",
    // A reader of the checkout runs shell commands: the user's own hooks and rules must not gate them.
    ...(reads ? ["--ignore-user-config", "--ignore-rules"] : []),
    "--skip-git-repo-check",
    "-C",
    dir,
    ...modelArgs,
    ...(schemaPath === undefined ? [] : ["--output-schema", schemaPath]),
    "-",
  ];
}

/** What the watcher saw: the first forbidden call and the last valid verdict before it. */
type Seen = { readonly forbidden: ForbiddenCall | null; readonly accepted: string | null };

/** What a finished codex process answered, or why it gave no answer. */
function replyOf(
  out: RunOutput,
  seen: Seen,
  limitMs: number,
): Result<ReviewerReply, ReviewerError> {
  // Read the events on every path: a failed call still reports what it used.
  const events = readCodexEvents(out.stdout);
  const usage = events.usage;
  // `tool_calls` stays absent when the call used no tool.
  const used = events.toolCalls > 0 ? { tool_calls: events.toolCalls } : {};
  if (seen.forbidden !== null) {
    // A verdict the strict protocol accepted before the forbidden call keeps its place.
    if (seen.accepted !== null) {
      return ok({ message: seen.accepted, usage, ...used });
    }
    const detail = describeForbidden(seen.forbidden);
    return err({
      kind: "process-failed",
      detail,
      usage,
      forbidden: seen.forbidden,
      ...used,
    });
  }
  if (out.timedOut) {
    return err({
      kind: "timed-out",
      detail: `no answer in ${limitMs} ms`,
      usage,
      ...used,
    });
  }
  if (out.exitCode !== 0) {
    const detail = events.failure ?? `exit code ${out.exitCode ?? out.signal}`;
    return err({
      kind: "process-failed",
      detail,
      usage,
      stderr: out.stderr,
      ...used,
    });
  }
  if (events.message === null) {
    const detail = events.failure ?? "codex gave no final message";
    return err({ kind: "no-message", detail, usage, ...used });
  }
  return ok({ message: events.message, usage: events.usage, ...used });
}

/** Parse only the final message returned by a schema-constrained call. */
function structuredReply(
  reply: Result<ReviewerReply, ReviewerError>,
): Result<ReviewerReply, ReviewerError> {
  if (!reply.ok) return reply;
  try {
    return ok({ ...reply.value, structured: JSON.parse(reply.value.message) });
  } catch {
    return err({
      kind: "process-failed",
      detail: "invalid structured JSON",
      usage: reply.value.usage,
    });
  }
}

/** The note for the second call when the first ended on a rejected shell command, else null. */
function retryNoteOf(reply: Result<ReviewerReply, ReviewerError>): string | null {
  const f = reply.ok ? undefined : reply.error.forbidden;
  return f?.tool === "shell" && f.command !== undefined ? retryNote(f.command) : null;
}

/** What the watcher does to a process group. A test passes a fake. */
export type GroupOps = {
  signal(pgid: number, signal: "SIGTERM" | "SIGKILL"): void;
  /** True while any process is left in the group. */
  alive(pgid: number): boolean;
};

const realGroups: GroupOps = {
  signal(pgid, signal) {
    try {
      process.kill(-pgid, signal);
    } catch {
      // The group is already gone.
    }
  },
  alive(pgid) {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  },
};

/** The forbidden call of a started shell command that is not a permitted read; reports a permitted one. */
function unpermittedRead(
  line: string,
  root: string,
  onRead: ((read: ShellRead) => void) | null,
): ForbiddenCall | null {
  const command = onRead === null ? null : startedCommand(line);
  if (command === null) return null;
  const read = shellRead(command);
  if (read !== null && insideRoot(root, read.operands)) {
    onRead?.(read);
    return null;
  }
  return {
    reason: "forbidden tool call",
    event_type: "item.started",
    tool: "shell",
    command: command.slice(0, MAX_COMMAND_CHARS),
  };
}

/**
 * Watches stdout by complete line. On the first forbidden tool call it sends SIGTERM to the
 * reviewer's own process group at once, and SIGKILL FORCE_KILL_MS later. `settle` runs after
 * the process has ended and keeps that deadline until the group is empty.
 */
function forbiddenWatch(
  clock: Clock,
  groups: GroupOps,
  root: string,
  /** Set when the call reads a checkout: each shell command must be a permitted read. */
  onRead: ((read: ShellRead) => void) | null,
) {
  const state: {
    pid: number | null;
    forbidden: ForbiddenCall | null;
    accepted: string | null;
    tail: string;
    killed: boolean;
    cancel: Cancel | null;
  } = { pid: null, forbidden: null, accepted: null, tail: "", killed: false, cancel: null };
  const check = (line: string) => {
    if (state.forbidden !== null) return;
    const found = forbiddenCall(line) ?? unpermittedRead(line, root, onRead);
    if (found === null) {
      const message = agentMessage(line);
      if (message !== null && "verdict" in parseVerdict(message)) state.accepted = message;
      return;
    }
    state.forbidden = found;
    const pid = state.pid;
    if (pid === null) return;
    state.cancel = clock.timer(FORCE_KILL_MS, () => {
      state.killed = true;
      groups.signal(pid, "SIGKILL");
    });
    groups.signal(pid, "SIGTERM");
  };
  return {
    seen: (): Seen => ({ forbidden: state.forbidden, accepted: state.accepted }),
    onSpawn: (pid: number) => {
      state.pid = pid;
    },
    onStdout: (text: string) => {
      const lines = (state.tail + text).split("\n");
      // A last piece without a newline is not a complete event yet.
      state.tail = lines.pop() ?? "";
      for (const line of lines) check(line);
    },
    /** Waits until the group is empty or killed, then drops the timer. */
    settle: async () => {
      const pid = state.pid;
      if (pid !== null) {
        while (state.forbidden !== null && !state.killed && groups.alive(pid)) {
          await clock.sleep(GROUP_POLL_MS);
        }
      }
      state.cancel?.();
    },
  };
}

/**
 * The production Reviewer: one `codex exec` per call, never `resume`. It runs under the
 * read-only sandbox, with --ephemeral (no session files). Without a checkout it runs in a new
 * empty directory that is removed afterwards; with one it runs there, and only the schema file
 * goes in the new directory. The prompt goes on stdin.
 */
export const codexReviewerWith =
  (start: StartProcess, groups: GroupOps = realGroups): ReviewerFactory =>
  (deps) => ({
    model: deps.model,
    // With a checkout, codex reads it under the read-only sandbox: it cannot write, and the
    // watcher still stops any tool call that is not a plain shell read.
    readsCheckout: true,
    // The code review keeps the prompt that holds the change, with no tool calls.
    readsCheckoutInGate: false,
    async review(prompt, options) {
      const dir = devdTemp("review", pidOwner());
      const { root, stdin, reads, onRead } = callShape(prompt, options?.checkout, dir, deps.logger);
      try {
        const schemaPath = options?.schema === undefined ? undefined : join(dir, "schema.json");
        if (schemaPath !== undefined) writeFileSync(schemaPath, JSON.stringify(options?.schema));
        const limitMs = callLimitMs(options, REVIEW_TIMEOUT_MS);
        const attempt = async (input: string): Promise<Result<ReviewerReply, ReviewerError>> => {
          const watch = forbiddenWatch(deps.clock, groups, root, onRead);
          const res = await startCodex(
            shaped(
              {
                args: codexArgs(root, deps.model, schemaPath, reads),
                purpose: "review: fresh codex session",
                timeoutMs: limitMs,
                cwd: root,
                stdin: input,
                maxOutputBytes: MAX_EVENT_BYTES,
              },
              options?.shape,
            ),
            { ...deps, onSpawn: watch.onSpawn, onStdout: watch.onStdout },
            start,
          );
          await watch.settle();
          if (!res.ok) {
            return err({
              kind: "process-failed",
              detail: describeRunError(res.error),
              usage: null,
            });
          }
          return replyOf(res.value, watch.seen(), limitMs);
        };
        let reply = await attempt(stdin);
        // A rejected shell command is the model's choice of shape: ask once more, naming it.
        const note = retryNoteOf(reply);
        if (note !== null) reply = await attempt(`${stdin}\n\n${note}`);
        return schemaPath === undefined ? reply : structuredReply(reply);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  });

export const codexReviewer: ReviewerFactory = codexReviewerWith(run);
