import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "../../core/clock.ts";
import type { EffortLevel, LaunchLimits } from "../../core/config.ts";
import { devdTemp } from "../../core/devd-temp.ts";
import type { Logger } from "../../core/log.ts";
import { err, ok, type Result } from "../../core/result.ts";
import {
  describeRunError,
  type RunDeps,
  type RunError,
  type RunOutput,
  type RunRequest,
  run,
  spawnDetached,
} from "../../core/run.ts";
import { secretLoader } from "../claude/launch.ts";
import { tmuxName } from "../claude/pane.ts";
import {
  checkCodexLaunch,
  claudeRunner,
  conversationOf,
  detachedEnv,
  prepareCodexGit,
  removePlanFiles,
  resumeRefusal,
  stashSecret,
  writePlanFiles,
} from "../claude/runner.ts";
import { trustSessionFolder } from "../claude/trust.ts";
import { codexLaunch } from "../codex/launch.ts";
import { codexHeadHoldsSubmodule, reconcileCodexPrivate } from "../codex/reconcile.ts";
import {
  CREDENTIAL_VARIABLES,
  type SessionError,
  type SessionRef,
  type SessionRunner,
  type SessionRunnerFactory,
  type SessionSpec,
  type SessionTarget,
  type StopOutcome,
  sessionBaseEnv,
  sessionName,
  VERIFIER_STAGING_VARIABLES,
  writeGitTemplate,
} from "../runner.ts";
import { sandboxedTarget } from "../sandbox-policy.ts";
import { hashSessionSecret } from "../secret.ts";
import { srtConfinedRun } from "../srt.ts";
import { ENDED_AT_ONCE, survivesStartup } from "../startup.ts";
import { type MacosSandbox, macosLaunch } from "./launch.ts";
import { scanOutsideMacos } from "./outside-scan.ts";
import { probeMacos } from "./probe.ts";
import {
  machineSessions,
  sameMembers,
  sessionPids,
  type TreeMember,
  treeMembers,
} from "./ps-scan.ts";

const START_TIMEOUT_MS = 60_000;
const STATUS_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 60_000;
/** A failed start adds this many of the log's last lines to its error. */
const LOG_LINES = 20;

/** tmux says this when no server listens on the socket, or the socket file is missing. */
const NO_SERVER = /no server running|No such file or directory/i;
/** A server runs but has no session of that name. */
const NO_SESSION = /can't find session/i;

type MacosRunnerOptions = {
  readonly probeCurrent?: (session: SessionRef) => boolean;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly lockDir: string;
  readonly model: string;
  readonly modelFor?: (target: SessionTarget) => string;
  readonly limits?: (role: SessionTarget["role"]) => LaunchLimits;
  readonly effort?: (
    role: SessionTarget["role"],
    target?: SessionTarget,
  ) => EffortLevel | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Set on a standalone install: ordinary Engineers start in the Claude Bash sandbox. */
  readonly engineerSandbox?: { readonly allowedHosts: readonly string[] };
  /** The Codex login folder. Unset keeps Codex launch disabled. */
  readonly codexHome?: string;
  readonly codexNetworkAccess?: boolean;
  /** Makes the private git folder and its wrapper. Tests pass a fake. */
  readonly prepareGit?: typeof prepareCodexGit;
  /** Brings the private git folder and the worktree to one commit. Tests pass a fake. */
  readonly reconcile?: typeof reconcileCodexPrivate;
  /** Tells whether the worktree HEAD holds a submodule entry. Tests pass a fake. */
  readonly headHoldsSubmodule?: typeof codexHeadHoldsSubmodule;
  readonly newId?: () => string;
  /** Starts a process. Tests pass a fake, so no tmux ever starts. */
  readonly exec?: (req: RunRequest, deps: RunDeps) => Promise<Result<RunOutput, RunError>>;
  /** Kills a process. Tests pass a fake, so no real process is signalled. */
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Starts the detached child. Tests pass a fake, so no real process starts. */
  readonly spawn?: (cmd: string[], options: DetachSpawnOptions) => { unref(): void };
};

/** How `detach` starts its child: in a session of its own, with no stdio. */
export type DetachSpawnOptions = {
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly detached: true;
  readonly stdio: ["ignore", "ignore", "ignore"];
};

/** SIGKILLs each pid; a process that ended by itself is skipped. Counts the kills. */
function killAll(
  kill: (pid: number, signal: NodeJS.Signals) => void,
  pids: readonly number[],
): Result<number, string> {
  let killed = 0;
  for (const pid of pids) {
    if (pid === process.pid) continue;
    try {
      kill(pid, "SIGKILL");
      killed++;
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ESRCH") continue;
      return err(`could not kill process ${pid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return ok(killed);
}

/** Why a start did not succeed, or null when tmux started the session. */
function startFailure(res: Result<RunOutput, RunError>): string | null {
  if (!res.ok) return describeRunError(res.error);
  if (res.value.timedOut) return "timed out";
  if (res.value.exitCode === 0) return null;
  const code = `exit code ${res.value.exitCode ?? res.value.signal}`;
  const stderr = res.value.stderr.trim();
  return stderr === "" ? code : `${code}: ${stderr}`;
}

function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * Claude Code sessions on macOS, each in a detached `tmux -L devd-<id>` server. This
 * card covers `start`, `stop` and `status`; the other methods come from `claudeRunner`
 * until their own cards replace them.
 */
export function createMacosRunner(opts: MacosRunnerOptions): SessionRunner {
  const { clock, logger } = opts;
  const exec = opts.exec ?? run;
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const base = claudeRunner(opts);
  const kill = opts.kill ?? ((pid, signal) => process.kill(pid, signal));
  const spawn = opts.spawn ?? ((cmd, o) => spawnDetached(cmd, o));
  const psDeps = { clock, logger, exec, lockDir: opts.lockDir };

  const startupDeps = {
    clock,
    logger,
    env: opts.env,
    status: (...a: Parameters<SessionRunner["status"]>) => runner.status(...a),
  };

  // macOS has no systemd: the runner has no unit list, so the check reads the processes.
  const { loadedUnits: _noUnits, ...macosBase } = base;
  const runner: SessionRunner = {
    ...macosBase,

    probeLive: async (session, limit) => {
      if (!opts.probeCurrent?.(session))
        return err({ kind: "status-failed", detail: "strict attempt is not current" });
      const result = await probeMacos(
        session,
        { clock, logger, lockDir: opts.lockDir, env: definedEnv(opts.env), exec },
        limit,
      );
      return opts.probeCurrent(session)
        ? result
        : err({ kind: "status-failed", detail: "strict attempt changed during observation" });
    },

    async start(spec) {
      const runtime = codexTarget(spec) ? "codex" : "claude";
      const unsafe = sandboxRefusal(spec, "start-failed");
      if (unsafe !== null) return err(unsafe);
      const sessionId = spec.sessionId ?? newId();
      const refused = spec.beforeLaunch?.(sessionId) ?? null;
      if (refused !== null) return err({ kind: "start-failed", detail: refused });
      const trusted = await trustClaude(spec, runtime);
      if (!trusted.ok) return trusted;
      const { failed, handle } = await launch(spec, sessionId, undefined, runtime);
      if (failed !== null) return err({ kind: "start-failed", detail: failed });
      const ref: SessionRef = {
        sessionId,
        name: sessionName(spec.target),
        runtime,
        handle,
      };
      if (!(await survivesStartup(startupDeps, ref)))
        return err({ kind: "start-failed", detail: failedWithLog(ENDED_AT_ONCE, sessionId) });
      return ok(ref);
    },

    async resume(session, spec) {
      const runtime = session.runtime === "codex" ? "codex" : "claude";
      if (runtime === "codex" && session.nativeSessionId === undefined)
        return err({
          kind: "resume-failed",
          detail: "Codex session has no recorded native session ID",
        });
      const unsafe = sandboxRefusal(spec, "resume-failed");
      if (unsafe !== null) return err(unsafe);
      const trusted = await trustClaude(spec, runtime);
      if (!trusted.ok) return trusted;
      const gone = resumeRefusal(runtime, session, spec, opts.env);
      if (gone !== null) return err(gone);
      const { failed, handle } = await launch(spec, session.sessionId, session, runtime);
      if (failed !== null) return err({ kind: "resume-failed", detail: failed });
      if (!(await survivesStartup(startupDeps, { ...session, handle })))
        return err({
          kind: "resume-failed",
          detail: failedWithLog(ENDED_AT_ONCE, session.sessionId),
        });
      return ok(undefined);
    },

    async outsideWork(sessionIds) {
      const found = await scanOutsideMacos({ clock, logger, env: opts.env, exec }, sessionIds);
      return found.ok ? found : err({ kind: "list-failed", detail: found.error });
    },

    async stop(session) {
      // When has-session or ps fails, nothing is killed.
      const seen = await runner.status(session);
      if (!seen.ok) return err({ kind: "stop-failed", detail: seen.error.detail });
      const before = await readMembers(session.sessionId);
      if (!before.ok) return err({ kind: "stop-failed", detail: before.error });
      const res = await exec(
        {
          cmd: "tmux",
          args: ["-L", tmuxName(session.sessionId), "kill-server"],
          env: definedEnv(opts.env),
          purpose: `session: stop ${session.name}`,
          timeoutMs: STOP_TIMEOUT_MS,
        },
        { clock, logger },
      );
      if (!res.ok) return err({ kind: "stop-failed", detail: describeRunError(res.error) });
      if (res.value.timedOut) return err({ kind: "stop-failed", detail: "timed out" });
      if (res.value.exitCode === 0) {
        return finishStop(session.sessionId, before.value.pids, before.value.tree, "stopped");
      }
      const stderr = res.value.stderr.trim();
      if (res.value.exitCode === 1 && NO_SERVER.test(stderr)) {
        return finishStop(session.sessionId, before.value.pids, before.value.tree, "already-ended");
      }
      return err({
        kind: "stop-failed",
        detail: stderr || `exit code ${res.value.exitCode ?? res.value.signal}`,
      });
    },

    async sweep(session) {
      const now = await runner.status(session);
      if (!now.ok) return err({ kind: "sweep-failed", detail: now.error.detail });
      if (now.value === "running") return ok(0);
      const pids = await sessionPids(psDeps, session.sessionId);
      if (!pids.ok) return err({ kind: "sweep-failed", detail: pids.error });
      const killed = killAll(kill, pids.value);
      return killed.ok ? ok(killed.value) : err({ kind: "sweep-failed", detail: killed.error });
    },

    async detach(argv) {
      // Only the allowlisted variables, by name, as on Linux.
      const env = detachedEnv(opts.env);
      const stash = stashSecret(opts.env, opts.lockDir);
      if (!stash.ok) return err({ kind: "detach-failed", detail: stash.error });
      const secretPath = stash.value;
      try {
        // `detached` makes the child call setsid, so it outlives this devd call.
        spawn(
          [
            ...(secretPath === null ? [] : secretLoader(secretPath)),
            "env",
            ...[...CREDENTIAL_VARIABLES, ...VERIFIER_STAGING_VARIABLES].flatMap((name) => [
              "-u",
              name,
            ]),
            "devd",
            ...argv,
          ],
          { env, cwd: env.HOME ?? "/", detached: true, stdio: ["ignore", "ignore", "ignore"] },
        ).unref();
      } catch (e) {
        // A child that did not start never read the file.
        if (secretPath !== null) rmSync(secretPath, { force: true });
        return err({ kind: "detach-failed", detail: e instanceof Error ? e.message : String(e) });
      }
      return ok(undefined);
    },

    async attemptUnitAbsent(sessionId) {
      const socket = await exec(
        {
          cmd: "tmux",
          args: ["-L", tmuxName(sessionId), "list-sessions"],
          env: { ...definedEnv(opts.env), LC_ALL: "C" },
          purpose: "session: check exact launch socket",
          timeoutMs: 2_000,
        },
        { clock, logger },
      );
      if (
        !socket.ok ||
        socket.value.timedOut ||
        socket.value.truncated ||
        socket.value.exitCode !== 1 ||
        !NO_SERVER.test(socket.value.stderr)
      )
        return false;
      const processes = await sessionPids(psDeps, sessionId);
      return processes.ok && processes.value.length === 0;
    },

    async machineSessions() {
      const found = await machineSessions(psDeps);
      return found.ok ? found : err({ kind: "list-failed", detail: found.error });
    },

    async machineSessionsStrict() {
      const found = await machineSessions(psDeps, true);
      return found.ok ? found : err({ kind: "list-failed", detail: found.error });
    },

    async status(session, statusOpts) {
      const res = await exec(
        {
          cmd: "tmux",
          args: [
            "-L",
            tmuxName(session.sessionId),
            "has-session",
            "-t",
            tmuxName(session.sessionId),
          ],
          env: definedEnv(opts.env),
          purpose: `session: status ${session.name}`,
          timeoutMs: Math.max(1, Math.min(STATUS_TIMEOUT_MS, statusOpts?.timeoutMs ?? Infinity)),
        },
        {
          clock,
          logger,
          ...(statusOpts?.signal === undefined ? {} : { signal: statusOpts.signal }),
        },
      );
      if (!res.ok) return err({ kind: "status-failed", detail: describeRunError(res.error) });
      if (res.value.timedOut) return err({ kind: "status-failed", detail: "timed out" });
      if (res.value.exitCode === 0) return ok("running");
      const stderr = res.value.stderr.trim();
      if (res.value.exitCode === 1 && (NO_SERVER.test(stderr) || NO_SESSION.test(stderr)))
        return ok("stopped");
      return err({
        kind: "status-failed",
        detail: stderr || `exit code ${res.value.exitCode ?? res.value.signal}`,
      });
    },
  };

  /** The session's pids by environment and registry, and its tmux tree: read before the stop. */
  async function readMembers(
    sessionId: string,
  ): Promise<Result<{ pids: number[]; tree: TreeMember[] }, string>> {
    const pids = await sessionPids(psDeps, sessionId);
    if (!pids.ok) return pids;
    // macOS hides the environment of some programs: the tmux tree finds them by parent.
    const tree = await treeMembers({ ...psDeps, env: opts.env }, sessionId);
    return tree.ok ? ok({ pids: pids.value, tree: tree.value }) : tree;
  }

  /** Kills what the stop left of the session and removes its log. */
  async function finishStop(
    sessionId: string,
    pids: readonly number[],
    tree: readonly TreeMember[],
    outcome: StopOutcome,
  ): Promise<Result<StopOutcome, SessionError>> {
    // A pid in the tree is ended only by its start time, even when the environment names it too.
    const inTree = new Set(tree.map((m) => m.pid));
    const same = await sameMembers(psDeps, tree);
    if (!same.ok) return err({ kind: "stop-failed", detail: same.error });
    const killed = killAll(kill, [
      ...new Set([...pids.filter((p) => !inTree.has(p)), ...same.value]),
    ]);
    if (!killed.ok) return err({ kind: "stop-failed", detail: killed.error });
    rmSync(logPath(sessionId), { force: true });
    return ok(outcome);
  }

  const logPath = (sessionId: string) => join(opts.lockDir, `log-${sessionId}`);
  const membersPath = (sessionId: string) => join(opts.lockDir, `members-${sessionId}`);
  const secretPath = (sessionId: string) => join(opts.lockDir, `secret-${sessionId}`);

  /** The last lines of a session's log, or null when it is missing, empty or unreadable. */
  function logTail(sessionId: string): string | null {
    try {
      const text = readFileSync(logPath(sessionId), "utf8").trimEnd();
      return text === "" ? null : text.split("\n").slice(-LOG_LINES).join("\n");
    } catch {
      return null;
    }
  }

  /** A start failure with the log's last lines; the run files of the failed session are removed. */
  function failedWithLog(detail: string, sessionId: string): string {
    const tail = logTail(sessionId);
    // A session that did not start never read the secret file; it is not left behind.
    rmSync(secretPath(sessionId), { force: true });
    rmSync(logPath(sessionId), { force: true });
    return tail === null ? detail : `${detail}: ${tail}`;
  }

  /** True when this launch runs in the Claude Bash sandbox: an ordinary Engineer on a standalone install. */
  const sandboxed = (spec: SessionSpec) =>
    opts.engineerSandbox !== undefined && sandboxedTarget(spec.target);

  /** A Claude session trusts its folders before the launch; a Codex session does not. */
  async function trustClaude(
    spec: SessionSpec,
    runtime: "claude" | "codex",
  ): Promise<Result<void, SessionError>> {
    return runtime === "claude" ? trustSessionFolder(spec, opts.lockDir, clock) : ok(undefined);
  }

  /** Why a sandboxed start or resume cannot go on, before anything is prepared or launched. */
  function sandboxRefusal(
    spec: SessionSpec,
    kind: "start-failed" | "resume-failed",
  ): SessionError | null {
    if (!sandboxed(spec)) return null;
    if (Bun.which("srt", { PATH: sessionBaseEnv(spec.env).PATH ?? "" }) === null)
      return {
        kind: "sandbox-missing",
        detail: "srt is not on PATH: install it with `bun add -g @anthropic-ai/sandbox-runtime`",
      };
    if ((spec.worktrees?.length ?? 0) > 1)
      return { kind, detail: "multiple worktree roots: a sandboxed Engineer has one checkout" };
    return null;
  }

  /** Brings the private folder and the worktree to one commit; the reason it cannot, or null. */
  async function sameCommit(
    spec: SessionSpec,
    sessionId: string,
    directory: string,
  ): Promise<string | null> {
    const base = sessionBaseEnv(spec.env);
    const heads = await (opts.reconcile ?? reconcileCodexPrivate)({
      lockDir: opts.lockDir,
      sessionId,
      worktree: spec.cwd,
      sandboxed: srtConfinedRun({
        srt: Bun.which("srt", { PATH: base.PATH ?? "" }) ?? "srt",
        writable: [directory],
        settingsDir: join(opts.lockDir, "srt-confined"),
      }),
      deps: { clock, logger },
      env: base,
    });
    if (!heads.ok) return `private git folder: ${heads.error}`;
    const submodule = await (opts.headHoldsSubmodule ?? codexHeadHoldsSubmodule)(
      spec.cwd,
      { clock, logger },
      base,
    );
    if (!submodule.ok) return `worktree HEAD: ${submodule.error}`;
    return submodule.value ? "the worktree HEAD holds a submodule entry" : null;
  }

  /** The private git folder and hosts of a sandboxed launch; a resume reuses the folder of the start. */
  async function prepareSandbox(spec: SessionSpec, sessionId: string) {
    if (!sandboxed(spec) || opts.engineerSandbox === undefined) return undefined;
    const git = await (opts.prepareGit ?? prepareCodexGit)(
      opts.lockDir,
      sessionId,
      spec.cwd,
      sessionBaseEnv(spec.env),
      { clock, logger },
    );
    if (!git.ok) return { failed: `private git folder: ${git.error}` };
    const failed = await sameCommit(spec, sessionId, git.value.directory);
    if (failed !== null) return { failed };
    return {
      value: {
        gitFolder: git.value.directory,
        gitBin: git.value.bin,
        allowedHosts: opts.engineerSandbox.allowedHosts,
      },
    };
  }

  function launchOptions(
    spec: SessionSpec,
    sessionId: string,
    resumed: SessionRef | undefined,
    sandbox: MacosSandbox | undefined,
  ): Parameters<typeof macosLaunch>[1] {
    return {
      ...(sandbox === undefined ? {} : { sandbox }),
      sessionId,
      model: opts.modelFor?.(spec.target) ?? opts.model,
      ...conversationOf(spec, resumed),
      ...(opts.limits === undefined ? {} : { limits: opts.limits(spec.target.role) }),
      ...effortOpt(spec.target),
      secretPath: secretPath(sessionId),
      membersPath: membersPath(sessionId),
      ...(spec.secret === undefined
        ? {}
        : { attemptPath: membersPath(`${sessionId}-${hashSessionSecret(spec.secret)}`) }),
      logPath: logPath(sessionId),
    };
  }

  /** True for an Engineer that the card places on Codex. */
  const codexTarget = (spec: SessionSpec) =>
    spec.target.role === "engineer" && spec.target.launch?.runner === "codex";

  /** Starts the tmux session of a plan; its stderr goes to the session log. */
  async function startTmux(
    plan: { cmd: string; args: string[]; env: Record<string, string> },
    sessionId: string,
    purpose: string,
  ) {
    mkdirSync(opts.lockDir, { recursive: true });
    // The log is created empty with mode 0600, so a line from an earlier start is not read.
    writeFileSync(logPath(sessionId), "", { mode: 0o600 });
    chmodSync(logPath(sessionId), 0o600);
    return startFailure(
      await exec(
        {
          cmd: "/bin/sh",
          args: ["-c", 'exec tmux "$@" 2>>"$0"', logPath(sessionId), ...plan.args],
          env: plan.env,
          purpose,
          timeoutMs: START_TIMEOUT_MS,
        },
        { clock, logger },
      ),
    );
  }

  /** Why a Codex launch cannot go on before anything is prepared, or null. */
  function codexRefusal(spec: SessionSpec): string | null {
    if (opts.engineerSandbox === undefined || opts.codexHome === undefined)
      return "Codex Engineer launch is disabled on this worker";
    if (Object.keys(spec.secretEnv ?? {}).length > 0)
      return "a Codex session cannot take verifier secrets";
    if (spec.target.role !== "engineer" || spec.target.model === undefined)
      return "Codex Engineer launch requires a pinned model";
    return writeGitTemplate(spec);
  }

  /** The Codex launch plan for a prepared private git folder. */
  function codexPlan(
    spec: SessionSpec,
    sessionId: string,
    resumed: SessionRef | undefined,
    git: MacosSandbox,
  ) {
    if (spec.target.role !== "engineer" || spec.target.model === undefined || !opts.codexHome)
      throw new Error("Codex Engineer launch is missing its configuration");
    return codexLaunch(spec, {
      sessionId,
      platform: "darwin",
      secretPath: secretPath(sessionId),
      messagePath: join(opts.lockDir, `message-${sessionId}`),
      instructionsPath: join(opts.lockDir, `instructions-${sessionId}`),
      model: spec.target.model,
      roleInstructions: readFileSync(spec.rolePromptFile, "utf8"),
      codexHome: opts.codexHome,
      context: opts.limits?.("engineer").codex,
      networkAccess: opts.codexNetworkAccess === true,
      staging: { bin: git.gitBin, directory: git.gitFolder },
      nativeSessionId: resumed?.nativeSessionId,
      register: {
        members: membersPath(sessionId),
        ...(spec.secret === undefined
          ? {}
          : { attempt: membersPath(`${sessionId}-${hashSessionSecret(spec.secret)}`) }),
      },
    });
  }

  /** Why the Codex sandbox or hooks do not hold for this launch, or null. */
  function codexUnusable(spec: SessionSpec, settings: readonly string[]) {
    return checkCodexLaunch(spec, {
      platform: "darwin",
      home: opts.codexHome,
      env: opts.env,
      limits: opts.limits?.("engineer"),
      effort: opts.effort?.("engineer", spec.target),
      network: opts.codexNetworkAccess === true,
      exec,
      clock,
      logger,
      macos: {
        settings,
        outside: devdTemp(
          "session-probe",
          spec.target.role === "engineer" ? spec.target.card : "",
          {
            env: spec.env,
            maxAgeS: 3600,
          },
        ),
      },
    });
  }

  /** The checked plan of a Codex launch, or the reason it cannot be made. */
  async function codexChecked(
    spec: SessionSpec,
    sessionId: string,
    resumed: SessionRef | undefined,
  ): Promise<{ plan: ReturnType<typeof codexLaunch> } | { failed: string }> {
    const refused = codexRefusal(spec);
    if (refused !== null) return { failed: refused };
    const sandbox = await prepareSandbox(spec, sessionId);
    if (sandbox === undefined)
      return { failed: "Codex Engineer launch is disabled on this worker" };
    if ("failed" in sandbox && sandbox.failed !== undefined) return { failed: sandbox.failed };
    if (sandbox.value === undefined)
      return { failed: "Codex Engineer launch is disabled on this worker" };
    let plan: ReturnType<typeof codexLaunch>;
    try {
      plan = codexPlan(spec, sessionId, resumed, sandbox.value);
    } catch (error) {
      return { failed: `could not prepare Codex launch: ${String(error)}` };
    }
    const unusable = await codexUnusable(spec, plan.permissionSettings ?? []);
    return unusable === null ? { plan } : { failed: unusable };
  }

  /** The launch of a Codex Engineer: the same private folder as Claude, then the sandbox check. */
  async function launchCodex(
    spec: SessionSpec,
    sessionId: string,
    resumed: SessionRef | undefined,
  ) {
    const checked = await codexChecked(spec, sessionId, resumed);
    if ("failed" in checked) return { failed: checked.failed, handle: "" };
    const { plan } = checked;
    writePlanFiles(plan, opts.lockDir);
    const why = await startTmux(
      plan,
      sessionId,
      `session: ${resumed === undefined ? "start" : "resume"} ${sessionName(spec.target)}`,
    );
    if (why !== null) removePlanFiles(plan);
    return {
      handle: tmuxName(sessionId),
      failed: why === null ? null : failedWithLog(why, sessionId),
    };
  }

  async function launch(
    spec: SessionSpec,
    sessionId: string,
    resumed: SessionRef | undefined,
    runtime: "claude" | "codex",
  ) {
    if (runtime === "codex") return launchCodex(spec, sessionId, resumed);
    const template = writeGitTemplate(spec);
    if (template !== null) return { failed: template, handle: "" };
    const sandbox = await prepareSandbox(spec, sessionId);
    if (sandbox !== undefined && "failed" in sandbox) return { failed: sandbox.failed, handle: "" };
    const plan = macosLaunch(spec, launchOptions(spec, sessionId, resumed, sandbox?.value));
    mkdirSync(opts.lockDir, { recursive: true });
    // The log is created empty with mode 0600, so a line from an earlier start is not read.
    writeFileSync(logPath(sessionId), "", { mode: 0o600 });
    chmodSync(logPath(sessionId), 0o600);
    if (plan.secretFile !== undefined)
      writeFileSync(plan.secretFile.path, plan.secretFile.content, { mode: 0o600 });
    const res = await exec(
      {
        cmd: plan.cmd,
        args: plan.args,
        env: plan.env,
        purpose: `session: ${resumed === undefined ? "start" : "resume"} ${sessionName(spec.target)}`,
        timeoutMs: START_TIMEOUT_MS,
      },
      { clock, logger },
    );
    const why = startFailure(res);
    return {
      handle: plan.handle,
      failed: why === null ? null : failedWithLog(why, sessionId),
    };
  }

  function effortOpt(target: SessionTarget): { effort?: EffortLevel } {
    const effort = opts.effort?.(target.role, target);
    return effort === undefined ? {} : { effort };
  }

  return runner;
}

export const macosRunner: SessionRunnerFactory = (deps) => createMacosRunner(deps);

/** The runner for a platform: macOS has `macosRunner`; every other platform keeps `claudeRunner`. */
export function runnerForPlatform(platform: NodeJS.Platform): SessionRunnerFactory {
  return platform === "darwin" ? macosRunner : claudeRunner;
}
