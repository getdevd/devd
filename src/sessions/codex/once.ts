import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ZodType, z } from "zod";
import type { Clock } from "../../core/clock.ts";
import { devdTemp, pidOwner } from "../../core/devd-temp.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";
import { describeRunError, type RunError, type RunOutput, run } from "../../core/run.ts";
import { SessionUsage } from "../../core/store.ts";
import { startCodex } from "../../gates/review/codex.ts";
import { agentMessage, parseLine, readCodexEvents } from "../../gates/review/codex-events.ts";
import { heldOnce } from "../../gates/review/held.ts";
import {
  codexExitDetail,
  LATEST_MODEL,
  type ProcessShape,
  shaped,
} from "../../gates/review/reviewer.ts";
import { type CommandCutHooks, commandCut, sweepMs } from "../command-cut.ts";
import { type OnceEnd, onceTrace } from "../once-trace.ts";
import { type SessionError, type SessionRunner, sessionBaseEnv } from "../runner.ts";

/** The existing structured one-shot contract, implemented by Codex rather than a role session. */
export function codexOnce(given: {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly model: string;
  readonly exec?: typeof run | undefined;
  readonly commandCut?: CommandCutHooks | undefined;
  /** Where a failed call keeps its trace (`~/.devd/once-trace`); unset: no trace. */
  readonly traceDir?: string | undefined;
  /** Set only by an eval run: the shape of the call's process. */
  readonly shape?: ProcessShape | undefined;
  /** The holds of tools that met a usage limit; unset (an eval run): none is read or stored. */
  readonly holds?: Parameters<typeof heldOnce>[2] | undefined;
}): Pick<SessionRunner, "once"> {
  // A log record is evidence, not a result: a failed write never changes a call or its cleanup.
  const opts = {
    ...given,
    logger: {
      log: (record) => {
        try {
          given.logger.log(record);
        } catch {
          // The record is lost; the call goes on.
        }
      },
    } satisfies Logger,
  };
  const call: Pick<SessionRunner, "once"> = {
    async once(req) {
      const dir = devdTemp("pmv-schema", pidOwner());
      const trace = onceTrace({
        clock: opts.clock,
        runtime: "codex",
        purpose: PURPOSE,
        timeoutMs: req.timeoutMs,
        sweepMs: sweepMs(req.timeoutMs),
        dir: opts.traceDir,
      });
      const cut = commandCut({
        clock: opts.clock,
        logger: opts.logger,
        timeoutMs: req.timeoutMs,
        onSweep: trace.sample,
        ...opts.commandCut,
      });
      const last: { end: OnceEnd | null; streamed: number; timedOut: boolean } = {
        end: null,
        streamed: 0,
        timedOut: false,
      };
      try {
        const schema = join(dir, "answer.json");
        const { $schema: _dialect, ...shape } = z.toJSONSchema(req.schema, {
          override: ({ jsonSchema }) => {
            if (jsonSchema.properties !== undefined) {
              jsonSchema.required = Object.keys(jsonSchema.properties);
            }
          },
        });
        writeFileSync(schema, JSON.stringify(shape));
        const model = req.model ?? opts.model;
        const seen = new StreamTally(opts.clock);
        const result = await startCodex(
          shaped(
            {
              args: codexArgs(req.noBash === true, model, schema),
              cwd: req.cwd,
              env: { ...sessionBaseEnv(opts.env), ...req.env },
              stdin: req.prompt,
              purpose: PURPOSE,
              timeoutMs: req.timeoutMs,
              maxOutputBytes: MAX_EVENT_BYTES,
            },
            opts.shape,
          ),
          {
            clock: opts.clock,
            logger: opts.logger,
            onSpawn: cut.onSpawn,
            onStdout: (text) => {
              seen.add(text);
              last.streamed += Buffer.byteLength(text);
              trace.stdout(text);
            },
          },
          opts.exec ?? run,
        );
        last.timedOut = result.ok && result.value.timedOut;
        const answer = !result.ok
          ? failed(describeRunError(result.error))
          : result.value.timedOut
            ? failed(seen.timeout(opts.clock.now()))
            : parsed(result.value, req.schema);
        if (!answer.ok) last.end = codexEnd(result, last.streamed);
        return answer;
      } catch (error) {
        last.end = { outcome: "error", pid: null, stdoutBytes: last.streamed, stderrBytes: 0 };
        return failed(String(error));
      } finally {
        // A timed-out call's group goes too: its leader may have exited while a member still
        // holds stdout.
        cut.stop({ group: last.timedOut });
        if (last.end !== null) trace.fail(last.end);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
  // Codex cannot show that no tool is exposed, so a request for none starts nothing.
  const callOnce = call.once.bind(call);
  const plain: Pick<SessionRunner, "once"> = {
    once: (req) => (req.noTools === true ? Promise.resolve(NO_TOOLS_REFUSED) : callOnce(req)),
  };
  return given.holds === undefined ? plain : heldOnce("codex", plain, given.holds);
}

const PURPOSE = "session: one-shot Codex verification";

const NO_TOOLS_REFUSED: Result<never, SessionError> = err({
  kind: "once-failed",
  detail: "a call with no tool at all is not available on the codex runner",
});

/** A command can print over the 1 MiB default into one event; the final message must survive. */
const MAX_EVENT_BYTES = 16 * 1024 * 1024;

/** The arguments of one `codex exec` call. */
function codexArgs(noBash: boolean, model: string, schema: string): string[] {
  return [
    "exec",
    "--json",
    "--ephemeral",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "--sandbox",
    noBash ? "read-only" : "danger-full-access",
    "--disable",
    "multi_agent",
    "--disable",
    "plugins",
    "-c",
    "mcp_servers={}",
    "-c",
    'web_search="disabled"',
    "-c",
    'approval_policy="never"',
    ...(noBash ? ["--disable", "shell_tool"] : ["--enable", "shell_tool"]),
    ...(model === LATEST_MODEL ? [] : ["-m", model]),
    "--output-schema",
    schema,
    "-",
  ];
}

/** How a failed call ended, for its trace. */
function codexEnd(result: Result<RunOutput, RunError>, streamed: number): OnceEnd {
  if (!result.ok)
    return { outcome: "spawn-failed", pid: null, stdoutBytes: streamed, stderrBytes: 0 };
  const out = result.value;
  return {
    outcome: out.timedOut ? "timeout" : out.exitCode === 0 ? "no-answer" : "exit-code",
    pid: out.pid,
    stdoutBytes: streamed,
    stderrBytes: Buffer.byteLength(out.stderr),
  };
}
const ERROR_CHARS = 200;
/** How much of a non-JSON reply the failure detail keeps, to show what the model said. */
const REPLY_CHARS = 200;

/**
 * Counts the events of the stream as they arrive, so a timeout can say what the call did.
 * It reads the pieces `run` hands on, not the kept stdout, which has a size cap.
 */
class StreamTally {
  #rest = "";
  #commands = 0;
  /** The start time of each command that has not ended, by item id. */
  readonly #open = new Map<string, number>();
  #error: string | null = null;
  #lastAt: number | null = null;
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  add(text: string): void {
    this.#lastAt = this.#clock.now();
    const lines = (this.#rest + text).split("\n");
    this.#rest = lines.pop() ?? "";
    for (const line of lines) this.#line(line);
  }

  #line(line: string): void {
    const event = parseLine(line);
    if (event === null) return;
    if (event.type === "item.started" && event.item.type === "command_execution")
      this.#open.set(event.item.id ?? "", this.#clock.now());
    else if (event.type === "item.completed" && event.item.type === "command_execution") {
      this.#commands++;
      this.#open.delete(event.item.id ?? "");
    } else if (event.type === "error") this.#error = event.message;
    else if (event.type === "turn.failed") this.#error = event.error.message;
  }

  /**
   * The timeout detail: the commands that ended, the ones still running and for how long,
   * and how long before the end the call last wrote.
   */
  timeout(now: number): string {
    if (this.#rest !== "") {
      this.#line(this.#rest);
      this.#rest = "";
    }
    if (this.#lastAt === null) return "timed out (no output)";
    const quiet = Math.floor((now - this.#lastAt) / 1000);
    const error = this.#error === null ? "" : `, last error: ${this.#error.slice(0, ERROR_CHARS)}`;
    const oldest = Math.min(...this.#open.values());
    const running =
      this.#open.size === 0
        ? ""
        : `, ${this.#open.size} running for ${Math.floor((now - oldest) / 1000)} s`;
    return `timed out (${this.#commands} commands done${running}, last output ${quiet} s before the limit${error})`;
  }
}

function failed(detail: string): Result<never, SessionError> {
  return err({ kind: "once-failed", detail });
}

/** Keep process errors, schema errors and missing usage on the existing failure path. */
function parsed<T>(
  out: RunOutput,
  schema: ZodType<T>,
): Result<{ value: T; usage: SessionUsage }, SessionError> {
  const events = readCodexEvents(out.stdout);
  if (out.exitCode !== 0) {
    return failed(codexExitDetail(events.failure ?? `exit code ${out.exitCode}`, out.stderr));
  }
  if (events.failure !== null) return failed(events.failure);
  if (events.message === null) return failed("no structured result");
  // A turn can end on a progress note after the answer: take the last message that fits the
  // schema, and keep the last message for the failure detail when none does.
  const fits = out.stdout
    .split("\n")
    .map(agentMessage)
    .filter((text): text is string => text !== null)
    .map((text) => jsonSchemaValue(text, schema))
    .filter((found) => found !== null)
    .at(-1);
  let value: { success: boolean; data?: T };
  if (fits !== undefined && fits !== null) value = { success: true, data: fits.value };
  else {
    let json: unknown;
    try {
      json = JSON.parse(events.message);
    } catch {
      return failed(
        `not JSON: the output is not a JSON document: ${JSON.stringify(events.message.slice(0, REPLY_CHARS))}`,
      );
    }
    value = schema.safeParse(json);
  }
  const usage = SessionUsage.safeParse(events.usage);
  if (!value.success || !usage.success || value.data === undefined) {
    return failed("invalid structured result or usage");
  }
  return ok({ value: value.data, usage: usage.data });
}

/** The value of a message that is a JSON document of the schema, else null. */
function jsonSchemaValue<T>(text: string, schema: ZodType<T>): { value: T } | null {
  try {
    const found = schema.safeParse(JSON.parse(text));
    return found.success ? { value: found.data } : null;
  } catch {
    return null;
  }
}
