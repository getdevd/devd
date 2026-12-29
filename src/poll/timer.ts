import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CliDeps } from "../cli/deps.ts";
import { EXIT_FAIL, EXIT_OK } from "../cli/deps.ts";
import { realProbe } from "../cli/probe.ts";
import {
  apiKeyEnvOf,
  type Config,
  type Connection,
  describeConfigError,
  devdHome,
  loadConfig,
  tickIntervalSeconds,
} from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { describeRunError, run } from "../core/run.ts";
import { SSH_SOCKET_SCOPE_VARIABLE } from "../remote/transport.ts";
import { appValues } from "../trackers/app-token.ts";
import { pollEnvPath, trackerKey } from "../trackers/key.ts";
import {
  type AgentSpec,
  bootout,
  bootstrap,
  CHECK_LABEL,
  POLL_LABEL,
  plistFor,
} from "./launchd.ts";
import { type SystemctlRunner, systemctl, type TimerAction } from "./systemctl.ts";

const SERVICE = "devd-poll.service";
const TIMER = "devd-poll.timer";
const CHECK_SERVICE = "devd-tick-check.service";
const CHECK_TIMER = "devd-tick-check.timer";
/** The no-tick check runs this often; it is its own unit so a stalled poll cannot hold it. */
const CHECK_EVERY_S = 60;
/**
 * systemd may move a start by up to this much to share a second with other timers. Its default
 * is 1 minute, which turned a 60 s timer into starts 120 s apart.
 */
const ACCURACY = "1s";
const LISTEN_SERVICE = "devd-owner-listen.service";
const DROP_IN_DIR = `${SERVICE}.d`;
const DROP_IN = "timeout.conf";
/**
 * systemd kills a oneshot service that runs longer than this. The tick pass ends at
 * 150 s (TICK_PASS_BUDGET_MS), so the service never meets this limit while it works.
 */
export const START_TIMEOUT_S = 180;
const SYSTEMCTL_MS = 30_000;
const DEFAULT_POLL_SECONDS = 60;
const SAFE = /^[A-Za-z0-9_+=:,./-]+$/;

function unitDir(deps: CliDeps): string {
  return join(deps.env.HOME ?? homedir(), ".config", "systemd", "user");
}

/** The platform of this install: `DEVD_TIMER_PLATFORM` when set (as `DEVD_GROOM_PLATFORM` is for the groom), else the machine's. */
function timerPlatform(deps: CliDeps): string {
  return deps.env.DEVD_TIMER_PLATFORM ?? (deps.probe ?? realProbe).platform;
}

function platformRefusal(deps: CliDeps): string | null {
  const platform = timerPlatform(deps);
  return platform === "linux" || platform === "darwin"
    ? null
    : `devd poll: only Linux (systemd user units) and macOS (launchd agents) are supported; this machine is ${platform}\n`;
}

function agentDir(deps: CliDeps): string {
  return join(deps.env.HOME ?? homedir(), "Library", "LaunchAgents");
}

const uidOf = (): number => process.getuid?.() ?? 501;

/** launchctl says one of these when the agent is not loaded: exit 3 (no such process) or 113 (no service). */
const NOT_LOADED = /No such process|Could not find service|^exit code (3|113)$/i;

/** Boots the agent out. Null when it is out, including when it was not loaded; else why it failed. */
async function bootoutAgent(runner: SystemctlRunner, label: string): Promise<string | null> {
  const failed = await bootout(runner, uidOf(), label);
  return failed === null || NOT_LOADED.test(failed) ? null : failed;
}

/** The macOS install: two launchd agents, each written, booted out (if loaded) and bootstrapped. */
async function installAgents(deps: CliDeps): Promise<number> {
  const who = "devd poll --install";
  const path = deps.env.PATH ?? "";
  // A plist holds any text, escaped; only a systemd unit file needs the safe characters.
  const devd = devdPath(deps, who, path, false);
  if (devd === null) return EXIT_FAIL;
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  const interval = config.ok ? tickIntervalSeconds(config.value) : DEFAULT_POLL_SECONDS;
  // An agent run finds the same devd home as this install did.
  const home = deps.env.DEVD_HOME === undefined ? {} : { DEVD_HOME: devdHome(deps.env) };
  const agents: AgentSpec[] = [
    {
      label: POLL_LABEL,
      args: ["poll"],
      intervalSeconds: interval,
      env: { PATH: path, ...home, [SSH_SOCKET_SCOPE_VARIABLE]: "poll" },
    },
    {
      label: CHECK_LABEL,
      args: ["poll", "--check-tick"],
      intervalSeconds: CHECK_EVERY_S,
      env: { PATH: path, ...home },
    },
  ];
  const dir = agentDir(deps);
  mkdirSync(dir, { recursive: true });
  const runner = runnerFor(deps);
  const envFile = pollEnvPath(devdHome(deps.env));
  for (const agent of agents) {
    const file = join(dir, `${agent.label}.plist`);
    writeAtomic(file, plistFor(agent, devd, envFile, START_TIMEOUT_S));
    const unloaded = await bootoutAgent(runner, agent.label);
    if (unloaded !== null) {
      deps.err(`${who}: ${unloaded}\n`);
      return EXIT_FAIL;
    }
    const failed = await bootstrap(runner, uidOf(), file);
    if (failed !== null) {
      deps.err(`${who}: ${failed}\n`);
      return EXIT_FAIL;
    }
  }
  warnUnseenKeys(deps, who, config);
  deps.out(`installed: devd poll runs every ${interval} s (agent ${POLL_LABEL})\n`);
  return EXIT_OK;
}

async function uninstallAgents(deps: CliDeps): Promise<number> {
  const runner = runnerFor(deps);
  const dir = agentDir(deps);
  let failed = false;
  for (const label of [POLL_LABEL, CHECK_LABEL]) {
    const unloaded = await bootoutAgent(runner, label);
    if (unloaded !== null) {
      // The agent may still run, so its plist stays for a retry.
      deps.err(`devd poll --uninstall: ${unloaded}\n`);
      failed = true;
      continue;
    }
    rmSync(join(dir, `${label}.plist`), { force: true });
  }
  if (failed) return EXIT_FAIL;
  deps.out(`removed ${POLL_LABEL}\n`);
  return EXIT_OK;
}

/** Runs each request through deps.exec (or the real runner), logging to devd.log. */
function runnerFor(deps: CliDeps): SystemctlRunner {
  return async (req) => {
    mkdirSync(devdHome(deps.env), { recursive: true });
    const logger = new JsonlFileLogger(join(devdHome(deps.env), "devd.log"), deps.clock);
    const full = {
      ...req,
      purpose: `poll timer: ${req.cmd} ${req.args.join(" ")}`,
      timeoutMs: SYSTEMCTL_MS,
    };
    const res = await (deps.exec ?? run)(full, { clock: deps.clock, logger });
    if (!res.ok) return describeRunError(res.error);
    if (res.value.timedOut) return "timed out";
    if (res.value.exitCode !== 0) {
      return res.value.stderr.trim() || `exit code ${res.value.exitCode}`;
    }
    return null;
  };
}

/** Writes the file unless it already holds exactly `text`, so a rerun changes nothing. */
function writeIfChanged(path: string, text: string): void {
  try {
    if (readFileSync(path, "utf8") === text) return;
  } catch {
    // A missing file is written below.
  }
  writeAtomic(path, text);
}

function writeAtomic(path: string, text: string): void {
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

/** Names that have a `NAME=<non-empty value>` line in `text`, as the unit's EnvironmentFile reads it. */
function namesSetIn(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0 && eq < line.length - 1) names.add(line.slice(0, eq));
  }
  return names;
}

/** Warns once when a connection names an app whose values are in neither the environment nor poll.env. */
function warnUnseenApp(
  deps: CliDeps,
  who: string,
  name: string,
  connection: Connection,
  config: Config,
  home: string,
): void {
  if (connection.kind !== "linear" || connection.app === undefined) return;
  if (appValues(config, connection, deps.env, home) !== null) return;
  const { client_id_env: id, client_secret_env: secret } = connection.app;
  deps.err(
    `${who}: warning: the app values of connection ${name} are not found (${id}, ${secret}); devd uses the API key until they are in the environment or ${pollEnvPath(home)}\n`,
  );
}

/** Warns about each connection whose key the timer cannot read. Never prints a value. */
function warnUnseenKeys(deps: CliDeps, who: string, config: ReturnType<typeof loadConfig>): void {
  const home = devdHome(deps.env);
  if (!config.ok) {
    deps.err(`${who}: warning: config not read: ${describeConfigError(config.error)}\n`);
    return;
  }
  const file = pollEnvPath(home);
  for (const [name, connection] of Object.entries(config.value.connections ?? {})) {
    const key = apiKeyEnvOf(connection);
    if (key === null) continue;
    const read = trackerKey(config.value, key, { kind: "poll-only", home });
    // A worker holds no key, so its timer needs none.
    if (!read.ok) return;
    warnUnseenApp(deps, who, name, connection, config.value, home);
    if (namesSetIn(read.value.text ?? "").has(key)) continue;
    deps.err(
      `${who}: warning: the timer will not see ${key} (connection ${name}); put the line ${key}=<key> in ${file}\n`,
    );
  }
}

/** Stops and removes a listener unit that an earlier install wrote. False when the stop failed. */
async function dropListener(deps: CliDeps, listenFile: string): Promise<boolean> {
  if (!existsSync(listenFile)) return true;
  const stopped = await systemctl(runnerFor(deps), "listen-disable");
  if (stopped !== null) {
    deps.err(`devd poll --install: ${stopped}\n`);
    return false;
  }
  rmSync(listenFile, { force: true });
  return true;
}

/** The absolute devd path that a unit file can hold; prints the reason and gives null when none. */
function devdPath(deps: CliDeps, who: string, path: string, safeOnly = true): string | null {
  const devd = deps.which("devd", path);
  const refusal =
    devd === null
      ? `${who}: devd is not on PATH\n`
      : !devd.startsWith("/")
        ? `${who}: devd is found at ${devd}, which is not an absolute path\n`
        : [
            ["the devd path", devd],
            ["PATH", path],
          ]
            .filter(([, value]) => safeOnly && !SAFE.test(value ?? ""))
            .map(([name]) => `${who}: ${name} has a character a unit file cannot hold safely\n`)[0];
  if (devd === null || refusal !== undefined) {
    deps.err(refusal ?? "");
    return null;
  }
  return devd;
}

export async function installTimer(deps: CliDeps): Promise<number> {
  const refusal = platformRefusal(deps);
  if (refusal !== null) {
    deps.err(refusal);
    return EXIT_FAIL;
  }
  return timerPlatform(deps) === "darwin" ? installAgents(deps) : installUnits(deps);
}

async function installUnits(deps: CliDeps): Promise<number> {
  const who = "devd poll --install";
  const path = deps.env.PATH ?? "";
  const devd = devdPath(deps, who, path);
  if (devd === null) return EXIT_FAIL;
  // The service manager kills every process the poll leaves, one of them the shared ssh
  // connection it started. The poll keeps its connections to itself, so no other command has a
  // call in flight on a connection that dies with the poll.
  const service = `[Unit]
Description=devd poll

[Service]
Type=oneshot
Environment=PATH=${path}
Environment=${SSH_SOCKET_SCOPE_VARIABLE}=poll
EnvironmentFile=-%h/.devd/poll.env
ExecStart=${devd} poll
`;
  // A config that cannot be read still installs, at the default interval; the warning below says why.
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  const interval = config.ok ? tickIntervalSeconds(config.value) : DEFAULT_POLL_SECONDS;
  const timer = `[Unit]
Description=Run devd poll every ${interval} s

[Timer]
OnBootSec=60
OnUnitActiveSec=${interval}
AccuracySec=${ACCURACY}
Unit=${SERVICE}

[Install]
WantedBy=timers.target
`;
  const checkService = `[Unit]
Description=devd tick stall check

[Service]
Type=oneshot
Environment=PATH=${path}
EnvironmentFile=-%h/.devd/poll.env
ExecStart=${devd} poll --check-tick
`;
  const checkTimer = `[Unit]
Description=Check every ${CHECK_EVERY_S} s that devd poll still ticks

[Timer]
OnBootSec=60
OnUnitActiveSec=${CHECK_EVERY_S}
AccuracySec=${ACCURACY}
Unit=${CHECK_SERVICE}

[Install]
WantedBy=timers.target
`;
  const listen = `[Unit]
Description=devd owner transport listener

[Service]
Environment=PATH=${path}
EnvironmentFile=-%h/.devd/poll.env
ExecStart=${devd} poll --listen
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
  const dir = unitDir(deps);
  mkdirSync(dir, { recursive: true });
  // The listener unit exists only while an owner transport is configured.
  const withListener = config.ok && config.value.owner_push?.transport_url !== undefined;
  const listenFile = join(dir, LISTEN_SERVICE);
  if (!withListener && !(await dropListener(deps, listenFile))) return EXIT_FAIL;
  writeAtomic(join(dir, SERVICE), service);
  if (withListener) writeAtomic(listenFile, listen);
  writeAtomic(join(dir, TIMER), timer);
  writeAtomic(join(dir, CHECK_SERVICE), checkService);
  writeAtomic(join(dir, CHECK_TIMER), checkTimer);
  mkdirSync(join(dir, DROP_IN_DIR), { recursive: true });
  writeIfChanged(
    join(dir, DROP_IN_DIR, DROP_IN),
    `[Service]\nTimeoutStartSec=${START_TIMEOUT_S}\n`,
  );
  const actions: TimerAction[] = ["daemon-reload", "enable", "restart"];
  for (const action of actions) {
    const failed = await systemctl(runnerFor(deps), action);
    if (failed !== null) {
      deps.err(`${who}: ${failed}\n`);
      return EXIT_FAIL;
    }
  }
  const listenActions: TimerAction[] = withListener ? ["listen-enable", "listen-restart"] : [];
  for (const action of listenActions) {
    const failed = await systemctl(runnerFor(deps), action);
    if (failed !== null) {
      deps.err(`${who}: ${failed}\n`);
      return EXIT_FAIL;
    }
  }
  warnUnseenKeys(deps, who, config);
  deps.out(`installed: devd poll runs every ${interval} s (timer ${TIMER})\n`);
  return EXIT_OK;
}

/** Removes the file devd wrote, and its directory when nothing else is in it. */
function removeDropIn(dir: string): void {
  rmSync(join(dir, DROP_IN_DIR, DROP_IN), { force: true });
  try {
    rmdirSync(join(dir, DROP_IN_DIR));
  } catch {
    // The directory holds a drop-in of the user, or is already gone.
  }
}

export async function uninstallTimer(deps: CliDeps): Promise<number> {
  const refusal = platformRefusal(deps);
  if (refusal !== null) {
    deps.err(refusal);
    return EXIT_FAIL;
  }
  if (timerPlatform(deps) === "darwin") return uninstallAgents(deps);
  const who = "devd poll --uninstall";
  const dir = unitDir(deps);
  const timerFile = join(dir, TIMER);
  if (existsSync(timerFile)) {
    const failed = await systemctl(runnerFor(deps), "disable");
    if (failed !== null) {
      deps.err(`${who}: ${failed}\n`);
      return EXIT_FAIL;
    }
  }
  const listenFile = join(dir, LISTEN_SERVICE);
  if (existsSync(listenFile)) {
    const stopped = await systemctl(runnerFor(deps), "listen-disable");
    if (stopped !== null) {
      deps.err(`${who}: ${stopped}\n`);
      return EXIT_FAIL;
    }
  }
  rmSync(listenFile, { force: true });
  rmSync(timerFile, { force: true });
  rmSync(join(dir, CHECK_TIMER), { force: true });
  rmSync(join(dir, CHECK_SERVICE), { force: true });
  rmSync(join(dir, SERVICE), { force: true });
  removeDropIn(dir);
  const failed = await systemctl(runnerFor(deps), "daemon-reload");
  if (failed !== null) {
    deps.err(`${who}: ${failed}\n`);
    return EXIT_FAIL;
  }
  deps.out(`removed ${TIMER}\n`);
  return EXIT_OK;
}
