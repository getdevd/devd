import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ZodType, z } from "zod";
import type { CliDeps } from "../../src/cli/deps.ts";
import { main } from "../../src/cli/router.ts";
import { type Clock, FakeClock } from "../../src/core/clock.ts";
import { err, ok, type Result } from "../../src/core/result.ts";
import type { SessionBuckets, SessionUsage } from "../../src/core/store.ts";
import { bucketsOfFiles } from "../../src/sessions/claude/buckets.ts";
import { detachedEnv } from "../../src/sessions/claude/runner.ts";
import { transcriptUsage } from "../../src/sessions/claude/transcript.ts";
import { sessionTempFolder } from "../../src/sessions/linux-launch.ts";
import {
  type MachineSession,
  type OutsideWork,
  type PaneReading,
  readsInProcess,
  type ScanReads,
  type SessionError,
  type SessionRef,
  type SessionRunner,
  type SessionRunnerFactory,
  type SessionSpec,
  type SessionStatus,
  type StopOutcome,
  sessionEnv,
  sessionName,
} from "../../src/sessions/runner.ts";
import { REPO_ROOT } from "./paths.ts";

/** The environment a real launch gives the session: `sessionEnv` plus the session temp folder. */
function launchEnv(spec: SessionSpec, sessionId: string): Record<string, string> {
  const env = sessionEnv(spec, sessionId);
  sessionTempFolder(spec, env);
  return env;
}

/** One devd call a session made: a hook or a command, with what it was given and returned. */
export type DevdCall = {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: string;
  readonly code: number;
  readonly out: string;
  readonly err: string;
};

export type DevdExec = (
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  stdin: string,
  /** Where the call runs; the default is the base dependencies' directory. */
  cwd?: string,
) => Promise<Omit<DevdCall, "argv" | "env" | "stdin">>;

/** What the scripted session does after it starts, in order. */
export type FakeStep =
  | { readonly kind: "tool"; readonly tool: string; readonly input: Record<string, unknown> }
  | { readonly kind: "devd"; readonly argv: readonly string[] }
  | { readonly kind: "run"; readonly run: (call: SessionCall) => Promise<void> };

/**
 * A devd call made as the session: its own environment (no tracker key) and working
 * directory. `env` adds variables to the session's environment for this call only.
 */
type SessionCall = (
  argv: readonly string[],
  env?: Readonly<Record<string, string>>,
) => Promise<DevdCall>;

/** A tool use and whether the PreToolUse hooks let it run. */
export type ToolOutcome = {
  readonly tool: string;
  readonly allowed: boolean;
  readonly hooks: readonly string[];
  readonly reasons: readonly string[];
};

const HooksFile = z.strictObject({
  hooks: z.record(
    z.string(),
    z.array(
      z.strictObject({
        matcher: z.string().optional(),
        hooks: z.array(
          z.strictObject({ type: z.literal("command"), command: z.string(), timeout: z.number() }),
        ),
      }),
    ),
  ),
});
type HooksFile = z.infer<typeof HooksFile>;

/** The plugin's hooks file: the hooks a real session runs. */
export function pluginHooks(): HooksFile {
  return HooksFile.parse(JSON.parse(readFileSync(join(REPO_ROOT, "plugin", "hooks.json"), "utf8")));
}

/** Claude Code's matcher rule: no matcher matches every tool; otherwise a whole-name regex. */
function matches(matcher: string | undefined, tool: string): boolean {
  return matcher === undefined || matcher === "" || new RegExp(`^(?:${matcher})$`).test(tool);
}

/** The commands the plugin runs for `event` (and, for tool events, for `tool`). */
export function hookCommands(hooks: HooksFile, event: string, tool?: string): string[] {
  return (hooks.hooks[event] ?? [])
    .filter((g) => tool === undefined || matches(g.matcher, tool))
    .flatMap((g) => g.hooks.map((h) => h.command));
}

/** Runs devd in this process with the given environment, as a hook or command would. */
export function inProcessDevd(base: Omit<CliDeps, "env" | "out" | "err" | "readStdin">): DevdExec {
  return async (argv, env, stdin, cwd) => {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      ...base,
      cwd: cwd ?? base.cwd,
      env,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      readStdin: async () => stdin,
    };
    const code = await main(argv, deps);
    return { code, out, err: errText };
  };
}

/**
 * The scripted stand-in for a Claude session, used by every caller's tests. A started
 * session gets the same environment the real runner gives one. Like a real session it
 * runs after `start` has returned: `drain` plays it, running the plugin's own hook
 * commands (SessionStart, then PreToolUse for each scripted tool use) and the scripted
 * devd commands through `devd`. `stop` runs SessionEnd; `resume` runs UserPromptSubmit
 * with the message. `usage` reads the JSONL a test puts in `transcripts` with the real
 * transcript reader.
 */
export class FakeSessionRunner implements SessionRunner {
  readonly specs: SessionSpec[] = [];
  readonly calls: DevdCall[] = [];
  readonly tools: ToolOutcome[] = [];
  /** Session ids `stop` was called for, in order. */
  readonly stops: string[] = [];
  readonly resumes: { readonly session: SessionRef; readonly spec: SessionSpec }[] = [];
  /** Each session's transcript text, by session id; none means no transcript yet. */
  readonly transcripts = new Map<string, string>();
  /** Sessions whose process ends by itself just before `stop` acts on it. */
  readonly endsBeforeStop = new Set<string>();
  /** Sessions whose transcript cannot be read now. */
  readonly unreadable = new Set<string>();
  /** Sessions whose `buckets` read fails; `unreadable` fails only the `usage` read. */
  readonly bucketsUnreadable = new Set<string>();
  /** Every `usage` and `buckets` read as `<verb> <session id>`, in order. */
  readonly measured: string[] = [];
  /** Sessions whose status cannot be read now. */
  readonly statusFails = new Set<string>();
  /** How many of the next `stop` calls fail, leaving the process running. */
  failingStops = 0;
  /** How many of the next `resume` calls fail, leaving the process stopped. */
  failingResumes = 0;
  /** How many of the next `detach` calls fail, starting nothing. */
  failingDetaches = 0;
  /** The devd commands `detach` was given, in order. */
  readonly detached: (readonly string[])[] = [];
  /**
   * What each detached unit would hold: its env (never the secret) and the secret of the caller
   * env, which the real unit loads from a file into its process only.
   */
  readonly detachedUnits: {
    argv: readonly string[];
    env: Record<string, string>;
    secret: string | null;
  }[] = [];
  readonly #status = new Map<string, SessionStatus>();
  readonly #env = new Map<string, Record<string, string>>();
  readonly #cwd = new Map<string, string>();
  readonly #devd: DevdExec;
  readonly #hooks: HooksFile;
  #pending: (() => Promise<void>)[] = [];
  /** The environment of the devd call that built this runner last. */
  #callerEnv: Record<string, string> = {};
  /** The secret each started session got; its detached commands carry it, as the real unit does. */
  readonly #secrets = new Map<string, string>();
  /** The session of the latest session call: a detach from a call with no session env is its. */
  #active = "";
  /** Each request `once` was given, in order. */
  readonly onceRequests: {
    readonly prompt: string;
    readonly schema: ZodType;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly noBash?: boolean;
    readonly model?: string;
  }[] = [];
  /** What `once` returns: a value with its usage, or an error. Unset means `once` is not scripted. */
  onceResult: Result<{ value: unknown; usage: SessionUsage }, SessionError> | null = null;
  /** What every started session does after it starts: steps, or steps chosen from its spec. */
  script: readonly FakeStep[] | ((spec: SessionSpec) => readonly FakeStep[]) = [];
  /**
   * What a session of a role does after each `resume`, once `drain` plays it, after the
   * UserPromptSubmit hooks. A real session runs after `resume` has returned, so these
   * steps are not played inside the `resume` call.
   */
  readonly onResume: { [role in SessionSpec["target"]["role"]]?: readonly FakeStep[] } = {};
  /** When set, start refuses with this error and runs nothing. */
  refuse: SessionError | null = null;

  constructor(devd: DevdExec, hooks: HooksFile = pluginHooks()) {
    this.#devd = devd;
    this.#hooks = hooks;
  }

  factory(): SessionRunnerFactory {
    return (deps) => {
      this.#callerEnv = {};
      for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) this.#callerEnv[k] = v;
      return this;
    };
  }

  async #call(
    argv: readonly string[],
    env: Record<string, string>,
    stdin = "",
    cwd?: string,
  ): Promise<DevdCall> {
    this.#active = env.DEVD_SESSION_ID ?? this.#active;
    // The real unit holds the session secret in its process env, apart from the launch plan.
    const secret = this.#secrets.get(this.#active);
    const run =
      secret === undefined || env.DEVD_SESSION_SECRET !== undefined
        ? env
        : { ...env, DEVD_SESSION_SECRET: secret };
    const res = await this.#devd(argv, run, stdin, cwd);
    const call = { argv, env, stdin, ...res };
    this.calls.push(call);
    return call;
  }

  async #hook(command: string, session: string, input: Record<string, unknown>) {
    const env = this.#env.get(session) ?? {};
    const argv = command.split(" ").slice(1);
    const stdin = JSON.stringify({ session_id: session, cwd: this.#cwd.get(session), ...input });
    return this.#call(argv, env, stdin);
  }

  async #event(session: string, event: string, input: Record<string, unknown> = {}) {
    for (const command of hookCommands(this.#hooks, event))
      await this.#hook(command, session, { hook_event_name: event, ...input });
  }

  async #tool(session: string, tool: string, input: Record<string, unknown>): Promise<void> {
    const commands = hookCommands(this.#hooks, "PreToolUse", tool);
    const reasons: string[] = [];
    for (const command of commands) {
      const call = await this.#hook(command, session, {
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_input: input,
      });
      // Exit 2 is Claude Code's "block this tool call"; stderr is the reason it shows.
      if (call.code === 2) reasons.push(call.err.trim());
    }
    this.tools.push({ tool, allowed: reasons.length === 0, hooks: commands, reasons });
  }

  /** Replaces the secret the session holds; a test that also changes the stored hash uses it. */
  setSecret(sessionId: string, secret: string): void {
    this.#secrets.set(sessionId, secret);
  }

  /** The secret the latest start or resume gave the session; "" for an unknown session. */
  secretOf(sessionId: string): string {
    return this.#secrets.get(sessionId) ?? "";
  }

  async start(spec: SessionSpec): Promise<Result<SessionRef, SessionError>> {
    if (this.refuse !== null) return err(this.refuse);
    if (spec.sessionId !== undefined && this.#status.get(spec.sessionId) === "running") {
      // A start repeated for a unit that is already live launches nothing.
      return ok({
        sessionId: spec.sessionId,
        name: sessionName(spec.target),
        runtime: "fake",
        handle: spec.sessionId,
        alreadyRunning: true,
      });
    }
    this.specs.push(spec);
    const sessionId =
      spec.sessionId ?? `00000000-0000-4000-8000-${String(this.specs.length).padStart(12, "0")}`;
    const ref = { sessionId, name: sessionName(spec.target), runtime: "fake", handle: sessionId };
    this.#env.set(sessionId, launchEnv(spec, sessionId));
    if (spec.secret !== undefined) this.#secrets.set(sessionId, spec.secret);
    this.#cwd.set(sessionId, spec.cwd);
    this.#status.set(sessionId, "running");
    if (!this.panes.has(sessionId)) this.panes.set(sessionId, "");
    const script = typeof this.script === "function" ? this.script(spec) : this.script;
    this.#pending.push(async () => {
      await this.#event(sessionId, "SessionStart", { source: "startup" });
      await this.#play(sessionId, script);
    });
    return ok(ref);
  }

  async #play(sessionId: string, steps: readonly FakeStep[]): Promise<void> {
    for (const step of steps) {
      if (step.kind === "tool") await this.#tool(sessionId, step.tool, step.input);
      else if (step.kind === "devd") await this.#call(step.argv, this.#env.get(sessionId) ?? {});
      else {
        const call: SessionCall = (argv, env = {}) =>
          this.#call(
            argv,
            { ...(this.#env.get(sessionId) ?? {}), ...env },
            "",
            this.#cwd.get(sessionId),
          );
        await step.run(call);
      }
    }
  }

  /** True while a started session, a resumed one or a detached command has not been played. */
  get queued(): boolean {
    return this.#pending.length > 0;
  }

  /** Plays every started session's script that has not run yet, in start order. */
  async drain(): Promise<void> {
    const pending = this.#pending;
    this.#pending = [];
    for (const play of pending) await play();
  }

  /** Ends a session's process without devd, as a crash or a kill would. */
  kill(sessionId: string): void {
    this.#status.set(sessionId, "stopped");
  }

  async stop(session: SessionRef): Promise<Result<StopOutcome, SessionError>> {
    this.stops.push(session.sessionId);
    if (this.failingStops > 0) {
      this.failingStops--;
      return err({ kind: "stop-failed", detail: "the unit did not stop" });
    }
    if (this.endsBeforeStop.has(session.sessionId)) this.#status.set(session.sessionId, "stopped");
    const scripted = this.statusOf.get(session.sessionId);
    if (scripted?.ok && scripted.value === "stopped")
      this.#status.set(session.sessionId, "stopped");
    if (this.#status.get(session.sessionId) === "stopped") return ok("already-ended");
    await this.#event(session.sessionId, "SessionEnd", { reason: "other" });
    this.#status.set(session.sessionId, "stopped");
    // A stopped unit reads stopped: a scripted `running` answer ends with the stop.
    this.statusOf.delete(session.sessionId);
    return ok("stopped");
  }

  async resume(session: SessionRef, spec: SessionSpec): Promise<Result<void, SessionError>> {
    this.resumes.push({ session, spec });
    if (this.failingResumes > 0) {
      this.failingResumes--;
      return err({ kind: "resume-failed", detail: "the unit did not start" });
    }
    this.#env.set(session.sessionId, launchEnv(spec, session.sessionId));
    this.#cwd.set(session.sessionId, spec.cwd);
    this.#status.set(session.sessionId, "running");
    if (!this.panes.has(session.sessionId)) this.panes.set(session.sessionId, "");
    // The hook inside the call runs before HQ stores the new hash, so it holds the old secret.
    await this.#event(session.sessionId, "UserPromptSubmit", { prompt: spec.firstMessage });
    if (spec.secret !== undefined) this.#secrets.set(session.sessionId, spec.secret);
    const steps = this.onResume[spec.target.role] ?? [];
    if (steps.length > 0) this.#pending.push(() => this.#play(session.sessionId, steps));
    return ok(undefined);
  }

  /**
   * Records the command; `drain` runs it, with the environment of the devd call that
   * asked, less the session variables.
   */
  async detach(argv: readonly string[]): Promise<Result<void, SessionError>> {
    if (this.failingDetaches > 0) {
      this.failingDetaches--;
      return err({ kind: "detach-failed", detail: "the unit did not start" });
    }
    this.detached.push(argv);
    this.detachedUnits.push({
      argv,
      env: detachedEnv(this.#callerEnv),
      secret: this.#callerEnv.DEVD_SESSION_SECRET ?? null,
    });
    // Like the real runner, the detached command runs outside the session: no session variables.
    const env = detachedEnv(this.#callerEnv);
    const secret = this.#secrets.get(this.#callerEnv.DEVD_SESSION_ID ?? this.#active);
    if (secret !== undefined) env.DEVD_SESSION_SECRET = secret;
    this.#pending.push(async () => {
      await this.#call(argv, env);
    });
    return ok(undefined);
  }

  async once<T>(req: {
    readonly prompt: string;
    readonly schema: ZodType<T>;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly noBash?: boolean;
    readonly model?: string;
  }): Promise<Result<{ readonly value: T; readonly usage: SessionUsage }, SessionError>> {
    this.onceRequests.push(req);
    const scripted = this.onceResult;
    if (scripted === null) throw new Error("FakeSessionRunner.once was called with no onceResult");
    if (!scripted.ok) return scripted;
    // The scripted value goes through the request's schema, as the real runner's answer does.
    return ok({ value: req.schema.parse(scripted.value.value), usage: scripted.value.usage });
  }

  async buckets(session: SessionRef): Promise<Result<SessionBuckets | null, SessionError>> {
    this.measured.push(`buckets ${session.sessionId}`);
    if (this.bucketsUnreadable.has(session.sessionId))
      return err({ kind: "usage-failed", detail: "the buckets cannot be read now" });
    const text = this.transcripts.get(session.sessionId);
    return ok(
      text === undefined ? null : bucketsOfFiles([{ path: session.sessionId, text }]).buckets,
    );
  }

  async usage(session: SessionRef): Promise<Result<SessionUsage | null, SessionError>> {
    this.measured.push(`usage ${session.sessionId}`);
    if (this.unreadable.has(session.sessionId))
      return err({ kind: "usage-failed", detail: "the transcript cannot be read now" });
    const text = this.transcripts.get(session.sessionId);
    return ok(text === undefined ? null : transcriptUsage([{ path: session.sessionId, text }]));
  }

  /**
   * What `activity` reads for every session, or `"fails"`. The default is a pane that just showed
   * output, so no test wakes a session by accident.
   */
  paneReading: PaneReading | "fails" = { quiet_s: 0, tool_running: false };

  /** Per-session results of the four reads; a session without an entry gets the defaults. */
  readonly statusOf = new Map<string, Result<SessionStatus, SessionError>>();
  readonly activityOf = new Map<string, Result<PaneReading, SessionError>>();
  readonly idleOf = new Map<string, Result<number | null, SessionError>>();
  readonly paneOf = new Map<string, Result<string, SessionError>>();
  /** Every `status`, `activity`, `idle` and `pane` call with its session id, in order. */
  readonly reads: { readonly verb: string; readonly sessionId: string; readonly lines?: number }[] =
    [];

  /**
   * The clock of each session's scan deadline. A fake one, so a unit test sets no real
   * timer; a test that moves the deadline sets its own.
   */
  scanClock: Clock = new FakeClock(0);

  /** Every `scan` call: its session ids and pane line count, in order. */
  readonly scanCalls: { readonly sessionIds: readonly string[]; readonly lines: number }[] = [];

  /** Like a runner on this host: the reads run in this process, through this runner's own reads. */
  async scan(
    sessions: readonly SessionRef[],
    lines: number,
  ): Promise<Result<ScanReads[], SessionError>> {
    this.scanCalls.push({ sessionIds: sessions.map((s) => s.sessionId), lines });
    return readsInProcess(this, sessions, lines, this.scanClock);
  }

  async activity(session: SessionRef): Promise<Result<PaneReading, SessionError>> {
    this.reads.push({ verb: "activity", sessionId: session.sessionId });
    const own = this.activityOf.get(session.sessionId);
    if (own !== undefined) return own;
    return this.paneReading === "fails"
      ? err({ kind: "idle-failed", detail: "the pane cannot be read now" })
      : ok(this.paneReading);
  }

  /**
   * The sessions `machineSessions` finds on the machine itself, apart from any row, or the
   * reason it cannot list them. The default is a machine that runs nothing of its own.
   */
  onMachine: MachineSession[] | string = [];

  /** What `outsideWork` finds, or the reason it cannot read it. */
  onOutside: OutsideWork | string = { foreign: [], load1: 0.1, cores: 4 };

  async outsideWork(): Promise<Result<OutsideWork, SessionError>> {
    return typeof this.onOutside === "string"
      ? err({ kind: "list-failed", detail: this.onOutside })
      : ok(this.onOutside);
  }

  /** The ids `loadedUnits` finds, or the reason it cannot list them. */
  loaded: string[] | string = [];
  /** Counts the `loadedUnits` calls. */
  loadedCalls = 0;

  async loadedUnits(): Promise<Result<string[], SessionError>> {
    this.loadedCalls += 1;
    return typeof this.loaded === "string"
      ? err({ kind: "list-failed", detail: this.loaded })
      : ok(this.loaded);
  }

  unitAbsent = true;

  async attemptUnitAbsent(): Promise<boolean> {
    return this.unitAbsent;
  }

  async machineSessions(): Promise<Result<MachineSession[], SessionError>> {
    return typeof this.onMachine === "string"
      ? err({ kind: "list-failed", detail: this.onMachine })
      : ok(this.onMachine);
  }

  async machineSessionsStrict(): Promise<Result<MachineSession[], SessionError>> {
    return typeof this.onMachine === "string"
      ? err({ kind: "list-failed", detail: this.onMachine })
      : ok(this.onMachine);
  }

  /** No session has a transcript to age here; a test that needs one overrides this. */
  async idle(session: SessionRef): Promise<Result<number | null, SessionError>> {
    this.reads.push({ verb: "idle", sessionId: session.sessionId });
    return this.idleOf.get(session.sessionId) ?? ok(null);
  }

  /** Each session's terminal text, by session id; a session without one has no live pane. */
  readonly panes = new Map<string, string>();
  /** Every `pane` call, in order. */
  readonly paneCalls: {
    readonly sessionId: string;
    readonly lines: number;
    /** Set only when the caller asked for styled text. */
    readonly styled?: boolean;
  }[] = [];

  async pane(
    session: SessionRef,
    lines: number,
    opts?: { readonly styled?: boolean; readonly timeoutMs?: number },
  ): Promise<Result<string, SessionError>> {
    this.paneCalls.push({
      sessionId: session.sessionId,
      lines,
      ...(opts?.styled === true ? { styled: true } : {}),
    });
    this.reads.push({ verb: "pane", sessionId: session.sessionId, lines });
    const own = this.paneOf.get(session.sessionId);
    if (own !== undefined) return own;
    const text = this.panes.get(session.sessionId);
    return text === undefined
      ? err({ kind: "pane-failed", detail: "no such pane", gone: true })
      : ok(text);
  }

  /** Every `sendKeys` call, in order. */
  readonly keysCalls: ({ readonly text: string } | "Enter")[] = [];
  /** Which `sendKeys` calls fail: the text ones, the Enter ones, or none. */
  failKeys: "text" | "enter" | null = null;

  async sendKeys(
    _session: SessionRef,
    keys: { readonly text: string } | "Enter",
  ): Promise<Result<void, SessionError>> {
    this.keysCalls.push(keys);
    const fails = this.failKeys === (keys === "Enter" ? "enter" : "text");
    return fails ? err({ kind: "keys-failed", detail: "the keys were not sent" }) : ok(undefined);
  }

  probeLive?: NonNullable<SessionRunner["probeLive"]>;

  async status(
    session: SessionRef,
    _opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<Result<SessionStatus, SessionError>> {
    this.reads.push({ verb: "status", sessionId: session.sessionId });
    const own = this.statusOf.get(session.sessionId);
    if (own !== undefined) return own;
    if (this.statusFails.has(session.sessionId))
      return err({ kind: "status-failed", detail: "the status cannot be read now" });
    const status = this.#status.get(session.sessionId);
    if (status === undefined) return err({ kind: "status-failed", detail: "no such session" });
    return ok(status);
  }
}
