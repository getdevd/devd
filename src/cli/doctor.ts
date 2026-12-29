import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  ownsUnsetLine,
  ownsUnsetProjects,
  retroModelRef,
  reviewersOf,
  standaloneInstall,
} from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { assertNever } from "../core/result.ts";
import { run } from "../core/run.ts";
import { VERSION, versionOfOutput } from "../core/version.ts";
import { fallbackReviewer } from "../gates/review/fallback.ts";
import { describeReviewerError, LATEST_MODEL } from "../gates/review/reviewer.ts";
import type { KeyExpiryFinding } from "../machines/tailscale.ts";
import { tickOffUntil } from "../poll/drill.ts";
import { checkDevdOnPath, checkSsh, type MachineCheck } from "../remote/checks.ts";
import { machineTransport, sshTransport, type Transport } from "../remote/transport.ts";
import {
  describeWriteBoundary,
  macosWriteBoundary,
  SANDBOX_FINDING,
  type WriteBoundary,
  writeBoundary,
} from "../sessions/claude/sandbox.ts";
import { probeSessionPath } from "../sessions/claude/worker-probe.ts";
import { checkCodexEngineer } from "../sessions/codex/engineer-check.ts";
import { codexPermissionSettings } from "../sessions/codex/launch.ts";
import type { MachineProbe } from "../sessions/machine.ts";
import {
  type BrokenTools,
  codexConfigured,
  lingerCheck,
  type MachineDeps,
  type Presence,
  TOOLS,
  type Tool,
  toolReport,
  toolsNeededOf,
} from "../sessions/machine.ts";
import {
  bunFailures,
  MEMORY_GIB_PER_SLOT,
  MIN_ENGINEER_CORES,
  type PreflightFailure,
  projectFailures,
  toolFailures,
} from "../sessions/preflight.ts";
import { devdBinaryFailures } from "../sessions/versions.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_HQ_MISMATCH, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { type HooksCheck, hooksLoadedCheck } from "./doctor-hooks.ts";
import { noProviderAliases, type ProviderCheck, providerPart } from "./doctor-providers.ts";
import {
  credentialPart,
  credentialsOk,
  type ReviewerCredential,
  reviewerCredentials,
} from "./doctor-reviewers.ts";
import { hqCallFor, hqStore } from "./hq-call.ts";
import { kitLines, kitMachines, kitNames } from "./kit.ts";
import { type MemoryGuard, memoryGuard, realMemoryGuardIo } from "./memory-guard.ts";
import { realProbe } from "./probe.ts";

type CheckState = "ok" | "fail" | "skipped";
type SandboxHostResult = Awaited<ReturnType<MachineProbe["sandboxHost"]>>;

/** The repo and config checks of one project in the machine config. */
type ProjectReport = {
  readonly repo: CheckState;
  readonly config: CheckState;
  /** `.bun-version` against the bun a session gets; skipped with no `.bun-version`. */
  readonly bun_version: CheckState;
  readonly failures: readonly PreflightFailure[];
  /** The fewest logical cores an Engineer machine needs for this project. */
  readonly min_engineer_cores: number;
};

/** The answer of the one request `devd doctor --review-model` makes to the review model. */
type ReviewModelProbe = {
  readonly tool: string;
  /** The configured model name, or `latest`. */
  readonly model: string;
  readonly ok: boolean;
  /** The provider's own text for a refusal; `not probed: <tool>` for a route with no probe. */
  readonly result: string;
};

type DoctorReport = {
  readonly ok: boolean;
  /** The check lines of each kit a project names; absent when no project names one. */
  readonly kit_lines?: readonly string[];
  /** Set only by `--review-model`. */
  readonly review_model_probe?: ReviewModelProbe;
  readonly version: string;
  readonly binary_on_path: boolean;
  readonly tools: Readonly<Record<Tool, Presence>>;
  /** The tools this machine needs, from the config: codex only with a codex reviewer. */
  readonly required_tools: readonly Tool[];
  /** The credential of each configured vertex or openrouter reviewer; absent when none is used. */
  readonly reviewer_credentials?: readonly ReviewerCredential[];
  /** One failure for each required tool that is missing; the check names match spawn preflight. */
  readonly tool_failures: readonly PreflightFailure[];
  /** The owner's claude.ai login, which every session uses. */
  readonly claude_login: Presence;
  /** What keeps an Engineer's writes inside its worktree on this machine. */
  readonly write_boundary: WriteBoundary["kind"];
  /** The Bash sandbox tools on this machine. It does not change `ok` yet: no launch needs it. */
  readonly sandbox_host: SandboxHostResult;
  /** Whether the user manager outlives the login (systemd on Linux only). */
  readonly linger: CheckState;
  /**
   * Swap, earlyoom and the cap of the work slice, on a Linux HQ only. It does not change `ok`.
   * `memory_guard_detail` holds the fix of each missing part, or the error of `could not check`.
   */
  readonly memory_guard?: "ok" | "fail" | "could not check";
  readonly memory_guard_detail?: string;
  /** The devd on the session PATH against this binary: `ok` or `fail`, skipped off Linux. */
  readonly devd_binary: CheckState;
  /** The devd-next plugin, which carries the hooks, is installed and enabled in Claude Code. */
  readonly hooks_loaded: CheckState;
  /** The login, sandbox and hook trust of a Codex Engineer; absent without `engineer_runners.codex`. */
  readonly codex_engineer?: "ok" | "fail";
  /** The configured plugin id; absent when `release.plugin_id` is unset. */
  readonly hooks_plugin?: string;
  /** This machine's logical cores. */
  readonly cores: number;
  /** The Engineer slots this machine's cores and memory suggest, at least 1. */
  readonly suggested_slots: number;
  readonly projects: Readonly<Record<string, ProjectReport>>;
  /** The optional integrations the config has no signal for; doctor makes no check for them. */
  readonly not_set_up: readonly ("GCE" | "Tailscale" | "plugin")[];
  /** The projects with no `owns`: devd changes nothing in them. Absent when none, and on a worker. */
  readonly owns_unset?: readonly string[];
  /** `fail` when `retro.enabled` is true and no model is set for the retro. */
  readonly retro_model?: "ok" | "fail";
  /** The time the drill switch holds while it is in the future; absent otherwise. */
  readonly drill_tick_off_until?: string;
  /** The SSH probe of each machine with `ssh`; only when the config has a `machines` key. */
  readonly machines?: Readonly<Record<string, MachineCheck>>;
  /** `devd` on the non-interactive ssh PATH of each machine whose ssh probe passed. */
  readonly devd_on_ssh_path?: Readonly<Record<string, MachineCheck>>;
  /** `claude --version` with the session PATH on each machine whose ssh probe passed. */
  readonly claude_runs?: Readonly<Record<string, MachineCheck>>;
  readonly worker_ready?: Readonly<Record<string, ReadyChecks>>;
  /** The cloud state of each machine with a `provider` block, next to the recorded state. */
  readonly providers?: Readonly<Record<string, ProviderCheck>>;
  /** Tailscale node keys that can expire; only when some machine has a `provider` block. */
  readonly key_expiry?: readonly KeyExpiryFinding[];
  /** Machines other than `hq` with no `provider` block, which the idle sweep never stops. */
  readonly no_provider?: readonly string[];
  /** One line for each machine project with fewer clones than slots. */
  readonly clone_gaps?: readonly string[];
  /** The checks of a worker, only when the config has an `hq` block. */
  readonly worker?: WorkerReport;
};

/** The checks a machine that reaches HQ runs on itself. */
type WorkerReport = {
  readonly hq_ssh: MachineCheck;
  readonly linger: MachineCheck;
  readonly session_path: MachineCheck;
  /** HQ answers a ping and speaks this binary's protocol and schema. */
  readonly hq_version: MachineCheck;
  /** One diagnostic for each command the probe unit did not find. */
  readonly missing: readonly string[];
};

function devdState(platform: string, failures: readonly PreflightFailure[]): CheckState {
  if (platform !== "linux") return "skipped";
  return failures.length === 0 ? "ok" : "fail";
}

function projectReport(
  failures: readonly PreflightFailure[],
  pinned: boolean,
  minCores: number,
): ProjectReport {
  const repoFailed = failures.some((f) => f.check === "repo");
  const state = (check: string): CheckState =>
    failures.some((f) => f.check === check) ? "fail" : repoFailed ? "skipped" : "ok";
  const bun = failures.some((f) => f.check === "bun-version") ? "fail" : pinned ? "ok" : "skipped";
  return {
    repo: repoFailed ? "fail" : "ok",
    config: state("config"),
    bun_version: bun,
    failures,
    min_engineer_cores: minCores,
  };
}

/** The repo, config and bun checks of each project of the machine config. */
async function projectReports(
  configured: Readonly<
    Record<string, { readonly repo: string; readonly min_engineer_cores?: number | undefined }>
  >,
  machine: MachineDeps,
  logger: Logger,
): Promise<Record<string, ProjectReport>> {
  const projects: Record<string, ProjectReport> = {};
  for (const [name, project] of Object.entries(configured)) {
    const failures = await projectFailures(project.repo, {
      clock: machine.clock,
      logger,
      env: machine.env,
    });
    const bun = failures.some((f) => f.check === "repo")
      ? []
      : await bunFailures(project.repo, machine);
    projects[name] = projectReport(
      [...failures, ...bun],
      machine.probe.platform === "linux" && existsSync(join(project.repo, ".bun-version")),
      project.min_engineer_cores ?? 1,
    );
  }
  return projects;
}

/** The alias doctor gives HQ in the one-machine list it builds from the `hq` block. */
const HQ_REACH = "hq";

const CLAUDE_VERSION_MS = 20_000;

/**
 * The PATH of a session: `~/.local/bin` first, then the machine's PATH without empty
 * entries and without a second `~/.local/bin`, as `sessionBaseEnv` builds it.
 */
const CLAUDE_SCRIPT =
  "p=$(printf '%s' \"$PATH\" | tr ':' '\\n' | grep -vxF -e '' -e \"$HOME/.local/bin\" | paste -sd: -); [ -z \"$p\" ] || p=\":$p\"; " +
  'PATH="$HOME/.local/bin$p" claude --version 2>&1';

/** Runs `claude --version` on a machine with the session PATH. */
async function checkClaudeRuns(transport: Transport, alias: string): Promise<MachineCheck> {
  const res = await transport.exec(alias, ["sh", "-c", CLAUDE_SCRIPT], {
    timeoutMs: CLAUDE_VERSION_MS,
  });
  const fix = `reinstall or repair claude on ${alias}`;
  if (!res.ok) {
    const e = res.error;
    const why =
      e.kind === "timeout"
        ? `timed out after ${e.timeoutMs} ms`
        : "detail" in e
          ? e.detail
          : e.kind;
    return { ok: false, result: "claude-not-run", fix, detail: `${alias}: ${e.kind}: ${why}` };
  }
  const text = res.value.stdout.trim();
  if (res.value.exitCode === 0 && /\d+\.\d+/.test(text))
    return { ok: true, result: "ok", fix: null };
  return {
    ok: false,
    result: "claude-version-failed",
    fix,
    detail: `${alias}: ${text === "" ? `exit ${res.value.exitCode}` : text}`,
  };
}

/** What one ssh read of a worker prints: devd's version, each tool, the claude login. */
export const READY_SCRIPT =
  'PATH="$HOME/.local/bin:$PATH"; printf "version %s\\n" "$(devd --version 2>/dev/null)"; ' +
  'for t in git tmux gh bun claude; do if command -v $t >/dev/null 2>&1; then echo "tool $t ok"; else echo "tool $t missing"; fi; done; ' +
  'if claude auth status >/dev/null 2>&1; then echo "login ok"; else echo "login fail"; fi';

/** The three rows of a worker's readiness: the devd version, the tools, the claude login. */
type ReadyChecks = { version: MachineCheck; tools: MachineCheck; login: MachineCheck };

/** One ssh read of a machine: green only when devd's version, the tools and the login all hold. */
async function checkWorkerReady(
  transport: Transport,
  alias: string,
  expected: string,
): Promise<ReadyChecks> {
  const res = await transport.exec(alias, ["sh", "-c", READY_SCRIPT], {
    timeoutMs: CLAUDE_VERSION_MS,
  });
  if (!res.ok || res.value.exitCode !== 0) {
    const why = res.ok ? `exit ${res.value.exitCode}` : res.error.kind;
    const red: MachineCheck = {
      ok: false,
      result: "unread",
      fix: `run devd machine bootstrap ${alias}`,
      detail: `${alias}: ${why}`,
    };
    return { version: red, tools: red, login: red };
  }
  const lines = res.value.stdout.split("\n").map((l) => l.trim());
  const foundRaw = lines.find((l) => l.startsWith("version "))?.slice("version ".length) ?? "";
  const found = versionOfOutput(foundRaw);
  const fix = `run devd machine bootstrap ${alias}`;
  const version: MachineCheck =
    found === expected
      ? { ok: true, result: "ok", fix: null }
      : {
          ok: false,
          result: found === "" ? "devd-version-unreadable" : "devd-version-mismatch",
          fix,
          detail: `${alias} runs ${found === "" ? "no devd" : found}, HQ is ${expected}`,
        };
  const missing = lines.filter((l) => l.endsWith(" missing")).map((l) => l.split(" ")[1] ?? "");
  const tools: MachineCheck =
    missing.length === 0 && lines.filter((l) => l.startsWith("tool ")).length === 5
      ? { ok: true, result: "ok", fix: null }
      : {
          ok: false,
          result: "tools-missing",
          fix,
          detail: `${alias}: ${missing.join(", ") || "unread"}`,
        };
  const login: MachineCheck = lines.includes("login ok")
    ? { ok: true, result: "ok", fix: null }
    : { ok: false, result: "claude-logged-out", fix: `run claude auth login on ${alias}` };
  return { version, tools, login };
}

/** The machine row: green only when ssh works and the version, tools and login checks pass. */
function withReadiness(probe: MachineCheck, ready: ReadyChecks | null): MachineCheck {
  if (!probe.ok || ready === null) return probe;
  const failed = [ready.version, ready.tools, ready.login].filter((c) => !c.ok);
  const first = failed[0];
  if (first === undefined) return probe;
  return {
    ok: false,
    result: `not ready: ${failed.map((c) => c.result).join(", ")}`,
    fix: first.fix,
    ...(first.detail === undefined ? {} : { detail: first.detail }),
  };
}

/**
 * The SSH probe of each machine that has `ssh`, in config order, and `devd` on the ssh PATH
 * of each whose probe passed (a stopped or unreachable machine has no second check).
 */
async function machineReports(
  machines: NonNullable<Config["machines"]>,
  transport: Transport,
  skipped: ReadonlySet<string>,
  expected: string,
): Promise<{
  machines: Record<string, MachineCheck>;
  devd_on_ssh_path: Record<string, MachineCheck>;
  claude_runs: Record<string, MachineCheck>;
  worker_ready: Record<string, ReadyChecks>;
}> {
  const aliases = Object.keys(machines);
  const checks = await Promise.all(
    aliases.map(async (alias) => {
      const ssh = machines[alias]?.ssh;
      if (ssh === undefined) return null;
      if (skipped.has(alias))
        return {
          probe: { ok: true, result: "skipped: recorded stopped", fix: null },
          devd: null,
          claude: null,
          ready: null,
        };
      const probe = await checkSsh(transport, alias, ssh, alias);
      return {
        probe,
        devd: probe.ok ? await checkDevdOnPath(transport, alias, ssh, alias, expected) : null,
        claude: probe.ok ? await checkClaudeRuns(transport, alias) : null,
        ready: probe.ok ? await checkWorkerReady(transport, alias, expected) : null,
      };
    }),
  );
  const out: Record<string, MachineCheck> = {};
  const devd: Record<string, MachineCheck> = {};
  const claude: Record<string, MachineCheck> = {};
  const ready: Record<string, ReadyChecks> = {};
  for (const [i, alias] of aliases.entries()) {
    const check = checks[i];
    if (check === null || check === undefined) continue;
    out[alias] = withReadiness(check.probe, check.ready);
    if (check.devd !== null) devd[alias] = check.devd;
    if (check.claude !== null) claude[alias] = check.claude;
    if (check.ready !== null) ready[alias] = check.ready;
  }
  return { machines: out, devd_on_ssh_path: devd, claude_runs: claude, worker_ready: ready };
}

/** Pings HQ through `hqStore`: ok when HQ answers, the refusal text when the versions differ. */
async function hqVersionCheck(deps: CliDeps): Promise<MachineCheck> {
  const fix = "update devd on the older machine";
  const call = hqCallFor(deps);
  if (call === null) return { ok: false, result: "no hq block in the config", fix: null };
  const res = await hqStore(call, deps.clock, deps.hqOps, "ping", {});
  if (res.ok) return { ok: true, result: "ok", fix: null };
  const e = res.error;
  if (e.kind === "failed" && e.exitCode === EXIT_HQ_MISMATCH)
    return { ok: false, result: e.stderr ?? e.message, fix };
  if (
    e.kind === "failed" &&
    e.exitCode === EXIT_USAGE &&
    (e.stderr ?? "").includes("unknown command")
  )
    return { ok: false, result: "HQ is older than this worker", fix };
  return { ok: false, result: e.message, fix: null };
}

/** The fix for a failed linger check; macOS has no linger, so the text names tmux and launchctl. */
function lingerFix(platform: string, user: string, linux: string): string {
  return platform === "darwin"
    ? `keep the tmux server running: check \`launchctl list\` shows devd for ${user}`
    : linux;
}

/** SSH to HQ, linger and the session PATH: what a worker needs to run sessions for HQ. */
export async function workerReport(
  hq: NonNullable<Config["hq"]>,
  machine: MachineDeps,
  linger: Awaited<ReturnType<typeof lingerCheck>>,
  deps: CliDeps,
  home: string,
): Promise<WorkerReport> {
  const exec = deps.exec ?? run;
  const ssh = sshTransport({
    machines: () => ({ [HQ_REACH]: { ssh: hq } }),
    home,
    clock: deps.clock,
    logger: machine.logger,
    exec,
  });
  const hq_ssh = await checkSsh(ssh, HQ_REACH, hq, "HQ");
  const lingerCheckResult: MachineCheck =
    linger.state === "fail"
      ? {
          ok: false,
          result: linger.detail,
          fix: lingerFix(machine.probe.platform, linger.user, "sudo loginctl enable-linger $USER"),
        }
      : { ok: true, result: linger.state === "ok" ? "ok" : linger.detail, fix: null };
  const probe = await probeSessionPath({
    clock: deps.clock,
    logger: machine.logger,
    env: deps.env,
    exec,
    nonce: () => crypto.randomUUID().replaceAll("-", ""),
  });
  const fix = "put the command on the session PATH (~/.local/bin comes first)";
  const session_path: MachineCheck =
    probe.kind === "ok"
      ? { ok: true, result: "ok", fix: null }
      : probe.kind === "missing"
        ? { ok: false, result: "missing", fix }
        : {
            ok: false,
            result: machine.probe.platform === "darwin" ? "the probe did not start" : probe.detail,
            fix:
              machine.probe.platform === "darwin"
                ? "check tmux starts a server on this machine"
                : "check systemd-run --user works on this machine",
          };
  return {
    hq_ssh,
    linger: lingerCheckResult,
    session_path,
    hq_version: await hqVersionCheck(deps),
    missing: probe.kind === "missing" ? probe.commands : [],
  };
}

type Remote = {
  machines?: Record<string, MachineCheck>;
  devd_on_ssh_path?: Record<string, MachineCheck>;
  claude_runs?: Record<string, MachineCheck>;
  worker_ready?: Record<string, ReadyChecks>;
  providers?: Record<string, ProviderCheck>;
  key_expiry?: KeyExpiryFinding[];
  no_provider?: string[];
  /** Machines recorded stopped: probed by no check, the kit's included. */
  stopped?: string[];
  clone_gaps?: string[];
  worker?: WorkerReport;
  /** Printed as a line when the recorded power states could not be read. */
  note?: string;
};

function remoteOk({
  machines,
  devd_on_ssh_path,
  claude_runs,
  worker_ready,
  providers,
  key_expiry,
  worker,
}: Remote): boolean {
  const workerOk =
    worker === undefined ||
    (worker.hq_ssh.ok && worker.linger.ok && worker.session_path.ok && worker.hq_version.ok);
  return (
    workerOk &&
    Object.values(machines ?? {}).every((m) => m.ok) &&
    Object.values(devd_on_ssh_path ?? {}).every((m) => m.ok) &&
    Object.values(claude_runs ?? {}).every((m) => m.ok) &&
    Object.values(worker_ready ?? {}).every((r) => r.version.ok && r.tools.ok && r.login.ok) &&
    Object.values(providers ?? {}).every((p) => p.ok) &&
    (key_expiry ?? []).every((f) => f.kind !== "unavailable")
  );
}

/** The machine and worker parts of the report; each is absent unless the config asks for it. */
async function remoteReports(
  config: Config,
  ctx: {
    readonly deps: CliDeps;
    readonly machine: MachineDeps;
    readonly linger: Awaited<ReturnType<typeof lingerCheck>>;
    readonly home: string;
    readonly logger: Logger;
  },
): Promise<Remote> {
  const { deps, home } = ctx;
  const out: Remote = { no_provider: [] };
  if (config.machines !== undefined) {
    const part = providerPart(config, deps, home, ctx.logger);
    if (part.note !== null) out.note = part.note;
    const transport =
      deps.transport ??
      machineTransport({
        machines: () => {
          const now = loadConfig(join(home, "config.json"));
          return now.ok ? (now.value.machines ?? {}) : {};
        },
        home,
        clock: deps.clock,
        logger: ctx.logger,
        exec: deps.exec,
      });
    const [machineChecks, cloud] = await Promise.all([
      machineReports(config.machines, transport, part.skipped, deps.version ?? VERSION),
      part.checks(),
    ]);
    out.stopped = [...part.skipped];
    out.machines = machineChecks.machines;
    out.devd_on_ssh_path = machineChecks.devd_on_ssh_path;
    out.claude_runs = machineChecks.claude_runs;
    out.worker_ready = machineChecks.worker_ready;
    Object.assign(out, cloud);
    out.no_provider = noProviderAliases(config.machines);
    out.clone_gaps = [];
  }
  if (config.hq !== undefined)
    out.worker = await workerReport(config.hq, ctx.machine, ctx.linger, deps, home);
  return out;
}

/** The optional integrations that the config has no signal for. */
function notSetUp(config: Config): DoctorReport["not_set_up"] {
  const machines = Object.values(config.machines ?? {});
  const out: DoctorReport["not_set_up"][number][] = [];
  if (!machines.some((m) => m.provider !== undefined)) out.push("GCE");
  if (!machines.some((m) => m.provider?.tailscale === true)) out.push("Tailscale");
  if (config.release?.plugin_id === undefined) out.push("plugin");
  return out;
}

/**
 * Checks tools by PATH lookup, and starts two processes when claude is on PATH:
 * `claude --version` and `claude auth status`. Then the linger check and, for each
 * project of the machine config, its repo and repo config.
 */
/** The `memory_guard` fields of the report; none off Linux or on a worker. */
async function doctorMemoryGuard(
  deps: CliDeps,
  platform: string,
  isWorker: boolean,
): Promise<Pick<DoctorReport, "memory_guard" | "memory_guard_detail">> {
  const io = deps.memoryGuard ?? (deps.probe === undefined ? realMemoryGuardIo(deps) : null);
  if (io === null || platform !== "linux" || isWorker) return {};
  const guard: MemoryGuard = await memoryGuard(io, true);
  if (guard.state === "ok") return { memory_guard: "ok" };
  const detail =
    guard.state === "fail" ? guard.fixes.map((f) => `${f.part}: ${f.fix}`).join("; ") : guard.error;
  return { memory_guard: guard.state, memory_guard_detail: detail };
}

function printMemoryGuard(report: DoctorReport, out: (text: string) => void): void {
  if (report.memory_guard === undefined) return;
  const mark =
    report.memory_guard === "ok" ? "ok  " : report.memory_guard === "fail" ? "FAIL" : "note";
  const detail = report.memory_guard_detail === undefined ? "" : ` (${report.memory_guard_detail})`;
  out(`${mark} memory_guard: ${report.memory_guard}${detail}\n`);
}

/** The retro model check: only when `retro.enabled` is true. */
/** The `owns_unset` field of the report: the projects with no `owns`; nothing when there is none. */
function ownsUnsetPart(cfg: Config): { owns_unset?: readonly string[] } {
  const names = ownsUnsetProjects(cfg);
  return names.length === 0 ? {} : { owns_unset: names };
}

function retroCheck(cfg: Config): { retro_model?: "ok" | "fail" } {
  if (cfg.retro?.enabled !== true) return {};
  return { retro_model: retroModelRef(cfg) === undefined ? "fail" : "ok" };
}

export async function doctorReport(
  deps: CliDeps,
  /** Tests inject a linger result; default: the machine's own check. */
  lingerOverride?: Awaited<ReturnType<typeof lingerCheck>>,
): Promise<{
  report: DoctorReport;
  boundary: WriteBoundary;
  lingerDetail: string;
  devdDetail: string;
  hooks: HooksCheck;
  powerNote: string | null;
  codexNeeded: boolean;
  codexEngineer: CodexEngineer;
}> {
  const path = deps.env.PATH ?? "";
  const binaryOnPath = deps.which("devd", path) !== null;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const cfg: Config = config.ok ? config.value : {};
  const logPath = (config.ok ? config.value.log_path : undefined) ?? join(home, "devd.log");
  const logger = new JsonlFileLogger(logPath, deps.clock);
  const machine = {
    clock: deps.clock,
    logger,
    env: deps.env,
    which: deps.which,
    probe: deps.probe ?? realProbe,
    version: deps.version,
  };
  const { tools, loggedIn, broken } = await toolReport(machine);
  const sandboxHost = await machine.probe.sandboxHost(deps.env, machine);
  // Only a standalone macOS install sandboxes its Engineers; every other install keeps the path deny.
  const boundary = boundaryOf(machine.probe.platform, cfg, sandboxHost.ok, deps.env);
  const linger = lingerOverride ?? (await lingerCheck(machine));
  const devdFailures = await devdBinaryFailures(machine);
  const guard = await doctorMemoryGuard(deps, machine.probe.platform, cfg.hq !== undefined);
  const hooks = hooksLoadedCheck(deps.env, deps.cwd, cfg.release?.plugin_id);
  const projects = await projectReports(cfg.projects ?? {}, machine, logger);
  const remote = await remoteReports(cfg, {
    deps,
    machine,
    linger,
    home,
    logger,
  });
  const { note: powerNote, stopped: _stopped, ...remoteParts } = remote;
  const kits = await Promise.all(
    kitNames(cfg).map((k) =>
      kitLines(
        k,
        deps,
        cfg,
        kitMachines(cfg).filter((m) => !(remote.stopped ?? []).includes(m)),
      ),
    ),
  );
  const drillOff = tickOffUntil(home, deps.clock);
  const required = toolsNeededOf(cfg, deps.env, deps.clock);
  const codexNeeded = codexConfigured(cfg);
  const codexEngineer = await codexEngineerOf(deps, machine, cfg, tools.codex, broken);
  const toolFails = toolFailures(tools, required, broken);
  const credentials = reviewerCredentials(cfg, deps.env);
  const toolsOk = toolsPass(credentials, toolFails, codexEngineer);
  const ok =
    remoteOk(remote) &&
    binaryOnPath &&
    toolsOk &&
    loggedIn &&
    boundary.kind !== "sandbox-missing" &&
    linger.state !== "fail" &&
    devdFailures.length === 0 &&
    hooks.state === "ok" &&
    Object.values(projects).every((p) => p.failures.length === 0) &&
    kits.every((k) => !k.fail);
  return {
    report: {
      ok,
      ...kitField(kits),
      version: deps.version ?? VERSION,
      binary_on_path: binaryOnPath,
      tools,
      required_tools: required,
      tool_failures: toolFails,
      ...credentialPart(credentials),
      claude_login: loggedIn ? "found" : "missing",
      write_boundary: boundary.kind,
      sandbox_host: sandboxHost,
      linger: linger.state,
      ...guard,
      devd_binary: devdState(machine.probe.platform, devdFailures),
      hooks_loaded: hooks.state,
      ...codexEngineerField(codexEngineer),
      ...(hooks.plugin === undefined ? {} : { hooks_plugin: hooks.plugin }),
      cores: machine.probe.cores,
      suggested_slots: Math.max(
        1,
        Math.min(
          Math.floor(machine.probe.cores / MIN_ENGINEER_CORES),
          Math.floor(machine.probe.memory_gib / MEMORY_GIB_PER_SLOT),
        ),
      ),
      projects,
      not_set_up: notSetUp(cfg),
      ...ownsUnsetPart(cfg),
      ...retroCheck(cfg),
      ...(drillOff === null ? {} : { drill_tick_off_until: drillOff }),
      ...remoteParts,
    },
    powerNote: powerNote ?? null,
    codexNeeded,
    codexEngineer,
    hooks,
    boundary,
    devdDetail:
      devdFailures[0] === undefined
        ? ""
        : `${devdFailures[0].detail} (fix: ${devdFailures[0].fix})`,
    lingerDetail:
      linger.state === "fail"
        ? `${linger.detail}: ${lingerFix(machine.probe.platform, linger.user, `run loginctl enable-linger ${linger.user}`)}`
        : linger.detail,
  };
}

/** The Codex Engineer check of the doctor; null when `engineer_runners.codex` is not set. */
type CodexEngineer = { readonly state: "ok" | "fail"; readonly detail: string } | null;

const toolsPass = (
  credentials: Parameters<typeof credentialsOk>[0],
  fails: Parameters<typeof credentialsOk>[1],
  codex: CodexEngineer,
) => credentialsOk(credentials, fails) && codex?.state !== "fail";
const codexEngineerField = (c: CodexEngineer) => (c === null ? {} : { codex_engineer: c.state });

async function codexEngineerOf(
  deps: CliDeps,
  machine: MachineDeps,
  cfg: Config,
  presence: Presence,
  broken: BrokenTools,
): Promise<CodexEngineer> {
  const codex = cfg.engineer_runners?.codex;
  if (codex === undefined) return null;
  const detail = await codexEngineerFailure(deps, machine, codex, presence, broken);
  return detail === null ? { state: "ok", detail: "" } : { state: "fail", detail };
}

/**
 * Runs the checks of a Codex Engineer start with a scratch folder for the worktree, and returns
 * the failure with its fix, or null when all pass. A Codex that is missing or broken fails first.
 */
async function codexEngineerFailure(
  deps: CliDeps,
  machine: MachineDeps,
  codex: NonNullable<NonNullable<Config["engineer_runners"]>["codex"]>,
  presence: Presence,
  broken: BrokenTools,
): Promise<string | null> {
  if (presence !== "found")
    return presence === "broken"
      ? `codex is broken: ${broken.codex ?? "codex --version failed"} (fix: repair or reinstall codex)`
      : "codex is missing (fix: install codex)";
  const platform = deps.platform ?? machine.probe.platform;
  const network = codex.network_access === true;
  const scratch = devdTemp("doctor-codex", pidOwner(), { env: deps.env, maxAgeS: 3600 });
  const outside =
    platform === "darwin"
      ? devdTemp("doctor-codex", pidOwner(), { env: deps.env, maxAgeS: 3600 })
      : "";
  try {
    const failed = await checkCodexEngineer({
      platform,
      home: codex.home,
      cwd: scratch,
      env: deps.env,
      network,
      exec: deps.exec ?? run,
      clock: deps.clock,
      logger: machine.logger,
      ...(platform === "darwin"
        ? {
            macos: {
              settings: codexPermissionSettings(network, scratch, undefined, join(scratch, ".git")),
              outside,
            },
          }
        : {}),
    });
    return failed === null ? null : `${failed.reason} (fix: ${failed.fix})`;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    if (outside !== "") rmSync(outside, { recursive: true, force: true });
  }
}

function printTools(
  report: DoctorReport,
  codexNeeded: boolean,
  codexEngineer: CodexEngineer,
  mark: (good: boolean) => string,
  out: (text: string) => void,
): void {
  for (const t of TOOLS) {
    if (t === "codex" && !codexNeeded) continue;
    if (report.tools[t] === "broken") {
      const why = report.tool_failures.find((f) => f.check === `tool:${t}`)?.detail ?? "";
      out(`FAIL tool:${t} broken${why === "" ? "" : `: ${why}`}\n`);
    } else out(`${mark(report.tools[t] === "found")} ${t} ${report.tools[t]}\n`);
  }
  if (codexEngineer !== null)
    out(
      codexEngineer.state === "ok"
        ? "ok   codex engineer\n"
        : `FAIL codex engineer: ${codexEngineer.detail}\n`,
    );
}

/** The hooks line; none when the plugin id is not configured and the check passes. */
function printHooks(report: DoctorReport, hooks: HooksCheck, out: (text: string) => void): void {
  if (report.hooks_loaded !== "ok") out(`FAIL hooks-loaded: ${hooks.detail}\n`);
  else if (hooks.plugin !== undefined)
    out(`ok   hooks loaded: plugin ${hooks.plugin} is installed and enabled\n`);
}

function printSandbox(host: SandboxHostResult, out: (text: string) => void): void {
  if (host.ok) {
    out("ok   sandbox host: bwrap, socat, srt and user namespaces\n");
    return;
  }
  for (const m of host.missing) out(`note sandbox ${m.what} missing (fix: ${m.fix})\n`);
}

/** The report field of the kit lines; nothing when no project names a kit. */
const kitField = (kits: readonly { readonly lines: readonly string[] }[]) =>
  kits.length === 0 ? {} : { kit_lines: kits.flatMap((k) => k.lines) };

function printKit(lines: readonly string[] | undefined, out: (text: string) => void): void {
  for (const l of lines ?? []) out(`${l}\n`);
}

/** One line for each project with no `owns`. */
function printOwnsUnset(names: readonly string[] | undefined, out: (text: string) => void): void {
  for (const name of names ?? []) out(`warn ${ownsUnsetLine(name)}\n`);
}

/** The write boundary to report: the per-start sandbox on standalone macOS, else the recorded finding. */
function boundaryOf(
  platform: string,
  cfg: Config,
  srtInstalled: boolean,
  env: CliDeps["env"],
): WriteBoundary {
  return platform === "darwin" && standaloneInstall(cfg)
    ? macosWriteBoundary(srtInstalled)
    : writeBoundary(SANDBOX_FINDING, env);
}

function printReport(
  report: DoctorReport,
  boundary: WriteBoundary,
  lingerDetail: string,
  devdDetail: string,
  hooks: HooksCheck,
  powerNote: string | null,
  codexNeeded: boolean,
  codexEngineer: CodexEngineer,
  out: (text: string) => void,
): void {
  const mark = (good: boolean) => (good ? "ok  " : "FAIL");
  out(`devd ${report.version}\n`);
  out(`${mark(report.binary_on_path)} devd on PATH\n`);
  printTools(report, codexNeeded, codexEngineer, mark, out);
  for (const c of report.reviewer_credentials ?? []) out(`${mark(c.ok)} ${c.name}: ${c.detail}\n`);
  const login = report.claude_login === "found";
  out(`${mark(login)} claude login ${login ? "(claude.ai)" : "missing: run claude auth login"}\n`);
  const boundaryMark =
    boundary.kind === "path-deny-only" ? "note" : mark(boundary.kind === "sandbox");
  out(`${boundaryMark} write boundary: ${describeWriteBoundary(boundary)}\n`);
  printSandbox(report.sandbox_host, out);
  out(
    `${report.linger === "fail" ? "FAIL" : report.linger === "ok" ? "ok  " : "note"} linger: ${lingerDetail}\n`,
  );
  printMemoryGuard(report, out);
  if (report.devd_binary !== "skipped")
    out(
      report.devd_binary === "ok"
        ? `ok   devd binary on the session PATH is ${report.version}\n`
        : `FAIL devd binary: ${devdDetail}\n`,
    );
  printHooks(report, hooks, out);
  if (report.retro_model === "fail")
    out(
      "FAIL retro: retro.enabled is true but models.retro is not set and the step_up list is empty\n",
    );
  out(`suggested slots: ${report.suggested_slots}\n`);
  if (report.drill_tick_off_until !== undefined)
    out(`warn drill: tick off until ${report.drill_tick_off_until}\n`);
  for (const name of report.not_set_up) out(`ok   ${name}: not set up\n`);
  printOwnsUnset(report.owns_unset, out);
  for (const [name, project] of Object.entries(report.projects)) printProject(name, project, out);
  printKit(report.kit_lines, out);
  printMachines(report, powerNote, out);
  if (report.worker !== undefined) printWorker(report.worker, out);
  printProbe(report.review_model_probe, out);
}

function printProbe(probe: ReviewModelProbe | undefined, out: (text: string) => void): void {
  if (probe === undefined) return;
  const name = `review model ${probe.tool}:${probe.model}`;
  if (!probe.ok) out(`FAIL ${name}: ${probe.result}\n`);
  else if (probe.result.startsWith("not probed")) out(`note ${name}: ${probe.result}\n`);
  else out(`ok   ${name}\n`);
}

function printReady(
  ready: ReadyChecks | undefined,
  alias: string,
  out: (text: string) => void,
): void {
  if (ready === undefined) return;
  out(`${checkLine(ready.version, `machine ${alias} devd version`)}\n`);
  out(`${checkLine(ready.tools, `machine ${alias} tools`)}\n`);
  out(`${checkLine(ready.login, `machine ${alias} claude login`)}\n`);
}

function printMachines(
  report: DoctorReport,
  powerNote: string | null,
  out: (text: string) => void,
): void {
  if (powerNote !== null) out(`note ${powerNote}\n`);
  for (const [alias, check] of Object.entries(report.machines ?? {})) {
    out(`${checkLine(check, `machine ${alias}`)}\n`);
    const onPath = report.devd_on_ssh_path?.[alias];
    if (onPath !== undefined) out(`${checkLine(onPath, `machine ${alias} devd on ssh PATH`)}\n`);
    const claude = report.claude_runs?.[alias];
    if (claude !== undefined) out(`${checkLine(claude, `machine ${alias} claude --version`)}\n`);
    printReady(report.worker_ready?.[alias], alias, out);
    const provider = report.providers?.[alias];
    if (provider !== undefined) out(`${checkLine(provider, `machine ${alias} provider`)}\n`);
  }
  for (const f of report.key_expiry ?? []) out(`${keyExpiryLine(f)}\n`);
  for (const line of report.clone_gaps ?? []) out(`warn ${line}\n`);
  for (const alias of report.no_provider ?? [])
    out(
      `warn machine ${alias}: no provider, so devd never stops it when idle (fix: add a provider block for ${alias} to ~/.devd/config.json)\n`,
    );
}

function keyExpiryLine(f: KeyExpiryFinding): string {
  switch (f.kind) {
    case "expires":
      return `warn machine ${f.machine}: tailscale node key expires ${f.expiry} (fix: disable node key expiry for ${f.machine} in the tailscale admin page)`;
    case "no-peer":
      return `note machine ${f.machine}: no tailscale peer matches host ${f.host}`;
    case "unavailable":
      return `FAIL tailscale status unavailable: ${f.detail}`;
    default:
      return assertNever(f);
  }
}

function checkLine(check: MachineCheck, what: string): string {
  const fix = check.fix === null ? "" : ` (fix: ${check.fix})`;
  return `${check.ok ? "ok  " : "FAIL"} ${what}: ${check.result}${check.detail === undefined ? "" : `: ${check.detail}`}${fix}`;
}

function printWorker(worker: WorkerReport, out: (text: string) => void): void {
  out(`${checkLine(worker.hq_ssh, "worker: ssh to hq")}\n`);
  out(`${checkLine(worker.hq_version, "worker: hq_version")}\n`);
  out(`${checkLine(worker.linger, "worker: linger")}\n`);
  if (worker.missing.length === 0)
    out(`${checkLine(worker.session_path, "worker: session PATH")}\n`);
  for (const name of worker.missing) {
    const fix = `install ${name}, or put it on the session PATH (~/.local/bin comes first)`;
    out(
      `${checkLine({ ...worker.session_path, result: `missing: ${name}`, fix }, "worker: session PATH")}\n`,
    );
  }
}

function printProject(name: string, project: ProjectReport, out: (text: string) => void): void {
  out(`ok   project ${name}: Engineer needs ${project.min_engineer_cores} cores\n`);
  if (project.failures.length === 0) out(`ok   project ${name}: repo and config\n`);
  if (project.bun_version === "ok") out(`ok   project ${name}: bun matches .bun-version\n`);
  for (const f of project.failures) out(`FAIL project ${name}: ${f.detail} (fix: ${f.fix})\n`);
}

const DoctorFlags = z.strictObject({
  json: z.boolean().optional(),
  "review-model": z.boolean().optional(),
});

/** The one request of a model probe may take this long. */
const PROBE_TIMEOUT_MS = 60_000;
const PROBE_PROMPT = "Reply with the single word: ok";

/**
 * One request, no retry, through the reviewer code a review uses, to the first `spec` reviewer.
 * A route with no CLI behind it (`vertex`, `openrouter`) makes no call.
 */
async function probeReviewModel(deps: CliDeps, config: Config): Promise<ReviewModelProbe> {
  const slot = reviewersOf(config, "spec")[0];
  if (slot === undefined)
    return { tool: "none", model: LATEST_MODEL, ok: false, result: "no reviewer" };
  const model = slot.model ?? LATEST_MODEL;
  if (slot.tool === "vertex" || slot.tool === "openrouter")
    return { tool: slot.tool, model, ok: true, result: `not probed: ${slot.tool}` };
  const home = devdHome(deps.env);
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const reviewer = fallbackReviewer("spec", [slot], deps.reviewer, { clock: deps.clock, logger });
  const reply = await reviewer.review(PROBE_PROMPT, { timeoutMs: PROBE_TIMEOUT_MS });
  if (reply.ok) return { tool: slot.tool, model, ok: true, result: "ok" };
  return { tool: slot.tool, model, ok: false, result: describeReviewerError(reply.error) };
}

export async function doctorCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    { json: { type: "boolean" }, "review-model": { type: "boolean" } },
    DoctorFlags,
  );
  if (!flags.ok) {
    deps.err(`devd doctor: ${flags.error}\n`);
    return EXIT_USAGE;
  }
  const json = flags.value.json === true;
  // A config that cannot be loaded is an error of doctor too; a missing file is an empty config.
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!loaded.ok) {
    deps.err(`${describeConfigError(loaded.error)}\n`);
    return EXIT_USAGE;
  }
  const base = await doctorReport(deps);
  const { boundary, lingerDetail, devdDetail, hooks, powerNote, codexNeeded, codexEngineer } = base;
  let report = base.report;
  if (flags.value["review-model"] === true) {
    const probe = await probeReviewModel(deps, loaded.value);
    report = { ...report, ok: report.ok && probe.ok, review_model_probe: probe };
  }
  if (json) {
    deps.out(`${JSON.stringify(report)}\n`);
  } else {
    printReport(
      report,
      boundary,
      lingerDetail,
      devdDetail,
      hooks,
      powerNote,
      codexNeeded,
      codexEngineer,
      deps.out,
    );
  }
  return report.ok ? EXIT_OK : EXIT_FAIL;
}
