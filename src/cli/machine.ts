import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { systemClock } from "../core/clock.ts";
import {
  type Config,
  type ConfigError,
  DEFAULT_MEMORY_LOW_PERCENT,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  hqDisk,
  loadConfig,
  loadRepoConfig,
  type ProviderConfig,
  type RepoConfig,
  releaseMachines,
  repoConfigPath,
  type SshTarget,
  validateConfig,
} from "../core/config.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import { JsonlFileLogger, MemoryLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeRunError, run } from "../core/run.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { VERSION, versionOfOutput } from "../core/version.ts";
import { fleetInstall, installCleanup, runCleanup } from "../machines/cleanup.ts";
import { syncProjectKeys } from "../machines/config-sync.ts";
import { isDiskCritical, readWorkerDisk, recordDiskReading } from "../machines/disk.ts";
import { healthOf, REPAIR_EVENT, repairOf } from "../machines/health.ts";
import { describeProviderError, providerFor } from "../machines/provider.ts";
import { isSyncVersion, syncMachineLocked } from "../machines/sync.ts";
import {
  localTransport,
  machineTransport,
  sshTransport,
  type Transport,
} from "../remote/transport.ts";
import { sandboxCheckScript } from "../sessions/claude/sandbox.ts";
import { prepareWorktree } from "../sessions/setup.ts";
import { sessionsLock } from "../sessions/spawn.ts";
import { rejectedVersions } from "../tick/release-state.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { hqCallFor } from "./hq-call.ts";

const SSH_TIMEOUT_MS = 20_000;
const LOCK_TIMEOUT_MS = 10_000;

const Flags = z.strictObject({
  ssh: z.string().min(1).optional(),
  port: z.string().min(1).optional(),
  gce: z.string().min(1).optional(),
  project: z.string().min(1).optional(),
  zone: z.string().min(1).optional(),
  account: z.string().min(1).optional(),
  host: z.string().min(1).optional(),
  user: z.string().min(1).optional(),
  key: z.string().min(1).optional(),
  slots: z.string().optional(),
  repo: z.array(z.string()).optional(),
});

const OPTIONS: ParseArgsOptionsConfig = {
  ssh: { type: "string" },
  port: { type: "string" },
  gce: { type: "string" },
  project: { type: "string" },
  zone: { type: "string" },
  account: { type: "string" },
  host: { type: "string" },
  user: { type: "string" },
  key: { type: "string" },
  slots: { type: "string" },
  repo: { type: "string", multiple: true },
};

const USAGE =
  "usage: devd machine add <alias> --ssh <user@host> --key <path> [--port <n>] [--slots <n>] [--repo <name>=<path> ...]\n" +
  "       devd machine add <alias> --gce <instance> --project <p> --zone <z> --account <a> --host <ssh host> --user <u> --key <path> [--port <n>] [--slots <n>] [--repo <name>=<path> ...]\n";

/** A plain ssh machine needs this much free disk, in KiB. */
const MIN_FREE_KB = 5 * 1024 * 1024;

/** One refusal: the check that failed, and why. Nothing was written. */
class Refusal extends Error {
  readonly check: string;
  constructor(check: string, detail: string) {
    super(detail);
    this.check = check;
  }
}

const RawConfig = z.record(z.string(), z.unknown());
type RawConfig = z.infer<typeof RawConfig>;
const RawMachines = z.record(z.string(), z.unknown());

function readRaw(path: string): { raw: RawConfig; text: string | null } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return { raw: {}, text: null };
    throw new Refusal("config", `${path}: cannot read: ${e instanceof Error ? e.message : e}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Refusal("config", `${path}: not valid JSON: ${e instanceof Error ? e.message : e}`);
  }
  const raw = RawConfig.safeParse(json);
  if (!raw.success) throw new Refusal("config", `${path}: not a JSON object`);
  return { raw: raw.data, text };
}

/** Splits each `name=path` at its first `=`; a repeated name appends its paths in order. */
function parseRepos(values: readonly string[]): Record<string, string[]> {
  const repos = new Map<string, string[]>();
  for (const value of values) {
    const at = value.indexOf("=");
    const name = at < 0 ? "" : value.slice(0, at);
    const path = at < 0 ? "" : value.slice(at + 1);
    if (name === "" || path === "")
      throw new Refusal("repo", `--repo "${value}" is not <name>=<path>`);
    repos.set(name, [...(repos.get(name) ?? []), path]);
  }
  return Object.fromEntries(repos);
}

/** The whole config with the new machine added, checked with the schema `loadConfig` uses. */
function candidate(path: string, raw: RawConfig, alias: string, machine: unknown): RawConfig {
  const listed = RawMachines.safeParse(raw.machines ?? {});
  if (!listed.success) throw new Refusal("config", `${path}: machines: not an object`);
  const machines = listed.data;
  if (alias === HQ_MACHINE) throw new Refusal("alias", `"${HQ_MACHINE}" is this machine`);
  if (Object.hasOwn(machines, alias)) throw new Refusal("alias", `${alias} is already listed`);
  const next = { ...raw, machines: { ...machines, [alias]: machine } };
  const valid = validateConfig(path, next);
  if (!valid.ok)
    throw new Refusal("config", describeConfigError(valid.error).replaceAll("\n", "; "));
  return next;
}

/** Deletes the config key `dotted` (a path joined with dots; a name may hold dots) from `node`. */
function removeKey(node: unknown, dotted: string): void {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return;
  for (const k of Object.keys(node)) {
    if (k === dotted) Reflect.deleteProperty(node, k);
    else if (dotted.startsWith(`${k}.`))
      removeKey(Reflect.get(node, k), dotted.slice(k.length + 1));
  }
}

/**
 * `loadConfig`, except that an unknown or removed key is a warning: the key is dropped, its
 * name is returned once, and no value changes. Any other problem is still an error.
 */
export function loadConfigWarn(
  path: string,
): Result<{ config: Config; warnings: string[] }, ConfigError> {
  const loaded = loadConfig(path);
  if (loaded.ok) return ok({ config: loaded.value, warnings: [] });
  const error = loaded.error;
  if (
    error.kind !== "invalid" ||
    error.problems.length === 0 ||
    !error.problems.every((p) => p.message === "unknown key")
  )
    return loaded;
  const json: unknown = JSON.parse(readFileSync(path, "utf8"));
  const keys = [...new Set(error.problems.map((p) => p.key))];
  for (const key of keys) removeKey(json, key);
  const valid = validateConfig(path, json);
  if (!valid.ok) return valid;
  const config = {
    ...valid.value,
    memory_low_percent: valid.value.memory_low_percent ?? DEFAULT_MEMORY_LOW_PERCENT,
  };
  return ok({
    config,
    warnings: keys.map((k) => `config key ${k} is unknown or removed: ignored`),
  });
}

async function checkMachine(
  transport: Transport,
  alias: string,
  repos: Readonly<Record<string, string[]>>,
  deps: CliDeps,
): Promise<void> {
  const exec = async (argv: string[], check: string) => {
    const res = await transport.exec(alias, argv, { timeoutMs: SSH_TIMEOUT_MS });
    if (!res.ok) throw new Refusal(check, `ssh failed: ${res.error.kind}`);
    return res.value;
  };
  const version = await exec(["devd", "--version"], "ssh");
  if (version.exitCode !== 0)
    throw new Refusal("ssh", "devd --version did not run on the machine over ssh");
  const theirs = versionOfOutput(version.stdout);
  const ours = deps.version ?? VERSION;
  if (theirs !== ours)
    throw new Refusal("version", `the machine has devd ${theirs}, HQ has ${ours}`);
  for (const [name, paths] of Object.entries(repos))
    for (const path of paths) {
      const git = await exec(["git", "-C", path, "rev-parse", "--is-inside-work-tree"], "repo");
      if (git.exitCode !== 0 || git.stdout.trim() !== "true")
        throw new Refusal("repo", `${path} (repo ${name}) is not a git checkout on the machine`);
    }
}

/** Edits the config through a temp file and a rename, under the config lock. */
async function editConfig(
  home: string,
  path: string,
  deps: CliDeps,
  edit: (raw: RawConfig) => RawConfig,
): Promise<void> {
  mkdirSync(home, { recursive: true });
  const lock = await acquireLock(
    `${path}.lock`,
    { timeoutMs: LOCK_TIMEOUT_MS },
    { clock: deps.clock },
  );
  if (!lock.ok) throw new Refusal("lock", describeLockError(lock.error));
  try {
    const { raw } = readRaw(path);
    const next = edit(raw);
    const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
    if (existsSync(path)) chmodSync(temp, statSync(path).mode & 0o777);
    renameSync(temp, path);
  } finally {
    lock.value.release();
  }
}

type Form =
  | { readonly kind: "plain"; readonly ssh: SshTarget }
  | { readonly kind: "gce"; readonly ssh: SshTarget; readonly provider: ProviderConfig };

/** Reads the flags as one of the two forms; a mix, or a part of a form, is refused. */
function formOf(flags: z.output<typeof Flags>): Form {
  const port = parsePort(flags.port);
  const withPort = (t: Omit<SshTarget, "port">): SshTarget =>
    port === undefined ? t : { ...t, port };
  const cloud = {
    gce: flags.gce,
    project: flags.project,
    zone: flags.zone,
    account: flags.account,
  };
  const given = (o: Record<string, unknown>) =>
    Object.entries(o)
      .filter(([, v]) => v !== undefined)
      .map(([k]) => `--${k}`);
  if (flags.ssh !== undefined) {
    const mixed = given({ ...cloud, host: flags.host, user: flags.user });
    if (mixed.length > 0)
      throw new Refusal("flags", `--ssh cannot be mixed with ${mixed.join(", ")}`);
    if (flags.key === undefined) throw new Refusal("flags", "--ssh needs --key <path>");
    const at = flags.ssh.indexOf("@");
    const user = flags.ssh.slice(0, Math.max(at, 0));
    const host = flags.ssh.slice(at + 1);
    if (at < 0 || user === "" || host === "")
      throw new Refusal("flags", `--ssh "${flags.ssh}" is not user@host`);
    return { kind: "plain", ssh: withPort({ host, user, key: flags.key }) };
  }
  const { gce, project, zone, account } = cloud;
  if (gce === undefined || project === undefined || zone === undefined || account === undefined) {
    const have = given(cloud).length;
    throw new Refusal(
      "flags",
      have === 0
        ? "give --ssh <user@host>, or the GCE flags with --host and --user"
        : "the GCE flags go together: --gce, --project, --zone and --account",
    );
  }
  const { host, user, key } = flags;
  if (host === undefined || user === undefined || key === undefined)
    throw new Refusal("flags", "the GCE form needs --host, --user and --key");
  return {
    kind: "gce",
    ssh: withPort({ host, user, key }),
    provider: { kind: "gce", project, zone, instance: gce, account },
  };
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > 65535)
    throw new Refusal("flags", `--port "${value}" is not a port from 1 to 65535`);
  return n;
}

/** Reach, OS and free disk of a plain ssh machine, over ssh with the named key. */
async function checkPlain(transport: Transport, alias: string): Promise<void> {
  const exec = async (argv: string[], check: string) => {
    const res = await transport.exec(alias, argv, { timeoutMs: SSH_TIMEOUT_MS });
    if (!res.ok) throw new Refusal(check, `ssh failed: ${res.error.kind}`);
    if (res.value.exitCode !== 0)
      throw new Refusal(check, `${argv[0]} exited ${res.value.exitCode}`);
    return res.value.stdout;
  };
  const os = (await exec(["uname", "-s"], "ssh")).trim();
  if (os !== "Linux")
    throw new Refusal("os", `the machine runs ${os || "an unknown OS"}, not Linux`);
  const df = (await exec(["df", "-Pk", "."], "disk")).trim().split("\n");
  const free = Number((df[1] ?? "").trim().split(/\s+/)[3]);
  if (!Number.isFinite(free)) throw new Refusal("disk", "the free disk size could not be read");
  if (free < MIN_FREE_KB)
    throw new Refusal(
      "disk",
      `${Math.floor(free / 1024)} MiB free; at least ${MIN_FREE_KB / 1024} MiB needed`,
    );
}

/** The Bash sandbox tools on the machine; a machine without them must not get Engineers. */
async function checkSandbox(transport: Transport, alias: string): Promise<void> {
  const res = await transport.exec(alias, ["sh", "-c", sandboxCheckScript()], {
    timeoutMs: SSH_TIMEOUT_MS,
  });
  if (!res.ok) throw new Refusal("sandbox", `ssh failed: ${res.error.kind}`);
  if (res.value.exitCode === 0) return;
  const lines = res.value.stdout.split("\n").filter((l) => l.startsWith("install sandbox "));
  throw new Refusal(
    "sandbox",
    lines.length > 0 ? lines.join("; ") : `the sandbox check exited ${res.value.exitCode}`,
  );
}

async function add(alias: string, flags: z.output<typeof Flags>, deps: CliDeps): Promise<void> {
  const home = devdHome(deps.env);
  const path = join(home, "config.json");
  const form = formOf(flags);
  const repos = parseRepos(flags.repo ?? []);
  const machine = {
    slots: flags.slots === undefined ? 1 : Number(flags.slots),
    ssh: form.ssh,
    ...(form.kind === "gce" ? { provider: form.provider } : {}),
    ...(Object.keys(repos).length === 0 ? {} : { repos }),
  };
  const { raw } = readRaw(path);
  // Cheap checks first: nothing reaches the cloud for an input that is wrong anyway.
  candidate(path, raw, alias, machine);

  const logPath = typeof raw.log_path === "string" ? raw.log_path : join(home, "devd.log");
  const logger = new JsonlFileLogger(logPath, deps.clock);
  const transport =
    deps.transport ??
    sshTransport({
      machines: () => ({ [alias]: { ssh: machine.ssh } }),
      home,
      clock: deps.clock,
      logger,
      exec: deps.exec,
    });
  if (form.kind === "plain") {
    await checkPlain(transport, alias);
    await checkSandbox(transport, alias);
    await editConfig(home, path, deps, (cur) => candidate(path, cur, alias, machine));
    return;
  }
  const provider = form.provider;
  const cloud = (deps.providers ?? providerFor)(provider, {
    clock: deps.clock,
    logger,
    exec: deps.exec,
  });
  const status = await cloud.status();
  if (!status.ok) throw new Refusal("provider", describeProviderError(status.error));
  if (status.value.state !== "running")
    throw new Refusal("provider", `${provider.instance} is ${status.value.raw}, not running`);

  await checkMachine(transport, alias, repos, deps);
  await checkSandbox(transport, alias);

  const identity = await cloud.identity();
  if (!identity.ok) throw new Refusal("identity", describeProviderError(identity.error));
  const seen = await transport.exec(alias, identity.value.probe, { timeoutMs: SSH_TIMEOUT_MS });
  if (!seen.ok) throw new Refusal("identity", `ssh failed: ${seen.error.kind}`);
  if (seen.value.exitCode !== 0 || seen.value.stdout.trim() !== identity.value.id)
    throw new Refusal(
      "identity",
      `the machine at ${form.ssh.host} is not the instance ${provider.instance} (its instance id differs)`,
    );

  await editConfig(home, path, deps, (cur) => candidate(path, cur, alias, machine));
}

const SLOTS_USAGE = "usage: devd machine slots <alias> <n>\n";
const REMOVE_USAGE = "usage: devd machine remove <alias> [--force]\n";

/** Sessions that run on a machine now, read from the store. */
function runningOn(alias: string, config: Config, deps: CliDeps): number {
  const home = devdHome(deps.env);
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) throw new Refusal("store", describeStoreError(store.error));
  try {
    return store.value.runningSessions().filter((r) => r.machine === alias).length;
  } finally {
    store.value.close();
  }
}

/** Runs one config edit of a listed machine on HQ, with the refusal shown as `devd machine <verb>`. */
async function machineEdit(
  verb: string,
  usage: string,
  args: readonly string[],
  options: ParseArgsOptionsConfig,
  schema: z.ZodType<Record<string, unknown>>,
  positionals: z.ZodType<string[]>,
  deps: CliDeps,
  run: (alias: string, rest: string[], flags: Record<string, unknown>) => Promise<void>,
): Promise<number> {
  const parsed = parseCommand(args, options, schema, positionals);
  if (!parsed.ok) {
    deps.err(`devd machine ${verb}: ${parsed.error}\n${usage}`);
    return EXIT_USAGE;
  }
  if (hqCallFor(deps) !== null) {
    deps.err(`devd machine ${verb} runs on HQ\n`);
    return EXIT_USAGE;
  }
  const [alias = "", ...rest] = parsed.value.positionals;
  try {
    await run(alias, rest, parsed.value.flags);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    deps.err(`devd machine ${verb}: ${e.check}: ${e.message}\n`);
    return EXIT_FAIL;
  }
  return EXIT_OK;
}

/** The machine entry of a config that lists it; `hq` is this machine and is never edited. */
function listed(raw: RawConfig, path: string, alias: string): Record<string, unknown> {
  const machines = RawMachines.safeParse(raw.machines ?? {});
  if (!machines.success) throw new Refusal("config", `${path}: machines: not an object`);
  if (alias === HQ_MACHINE) throw new Refusal("alias", `"${HQ_MACHINE}" is this machine`);
  if (!Object.hasOwn(machines.data, alias)) throw new Refusal("alias", `${alias} is not listed`);
  return machines.data;
}

function loadFor(deps: CliDeps): { home: string; path: string; config: Config } {
  const home = devdHome(deps.env);
  const path = join(home, "config.json");
  const config = loadConfig(path);
  if (!config.ok)
    throw new Refusal("config", describeConfigError(config.error).replaceAll("\n", "; "));
  return { home, path, config: config.value };
}

/** `devd machine slots <alias> <n>`: lowering it stops new starts only; no session is touched. */
async function slots(args: readonly string[], deps: CliDeps): Promise<number> {
  return machineEdit(
    "slots",
    SLOTS_USAGE,
    args,
    {},
    z.strictObject({}),
    z.tuple([
      z.string().min(1),
      z.string().regex(/^[1-9]\d*$/, "<n> is a whole number, 1 or more"),
    ]),
    deps,
    async (alias, rest) => {
      const n = Number(rest[0]);
      const { home, path, config } = loadFor(deps);
      const running = runningOn(alias, config, deps);
      await editConfig(home, path, deps, (raw) => {
        const machines = listed(raw, path, alias);
        const next = {
          ...raw,
          machines: { ...machines, [alias]: { ...RawConfig.parse(machines[alias]), slots: n } },
        };
        const valid = validateConfig(path, next);
        if (!valid.ok)
          throw new Refusal("config", describeConfigError(valid.error).replaceAll("\n", "; "));
        return next;
      });
      deps.out(`${alias}: ${n} slots\n`);
      deps.out(
        running > n
          ? `suggestion: ${running} sessions run here, more than ${n}; they keep running, and no new session starts until fewer than ${n} run\n`
          : `suggestion: ${running} sessions run here; ${n - running} slots free. Size slots to the machine's cores and memory (devd doctor on it prints a figure)\n`,
      );
    },
  );
}

/** `devd machine remove <alias>`: refused while sessions run on it, unless forced. */
async function remove(args: readonly string[], deps: CliDeps): Promise<number> {
  return machineEdit(
    "remove",
    REMOVE_USAGE,
    args,
    { force: { type: "boolean" } },
    z.strictObject({ force: z.boolean().optional() }),
    z.tuple([z.string().min(1)]),
    deps,
    async (alias, _rest, flags) => {
      const { home, path, config } = loadFor(deps);
      // The lock every session start holds: no session can start between the check and the edit.
      const held = await sessionsLock({ lockDir: join(home, "locks"), clock: deps.clock });
      if (!held.ok) throw new Refusal("lock", held.error);
      let dropped = false;
      try {
        const running = runningOn(alias, config, deps);
        if (running > 0 && flags.force !== true)
          throw new Refusal(
            "sessions",
            `${running} sessions run on ${alias}; use --force to remove it anyway`,
          );
        await editConfig(home, path, deps, (raw) => {
          const machines = listed(raw, path, alias);
          const { [alias]: _gone, ...rest } = machines;
          const release = RawConfig.safeParse(raw.release).data ?? {};
          const list = z.array(z.string()).safeParse(release.sync_machines).data ?? [];
          dropped = list.includes(alias);
          const next: Record<string, unknown> = { ...raw, machines: rest };
          if (dropped)
            next.release = { ...release, sync_machines: list.filter((a) => a !== alias) };
          const valid = validateConfig(path, next);
          if (!valid.ok)
            throw new Refusal("config", describeConfigError(valid.error).replaceAll("\n", "; "));
          return next;
        });
      } finally {
        held.value.release();
      }
      deps.out(`removed ${alias}\n`);
      if (dropped) deps.out(`dropped ${alias} from release.sync_machines\n`);
    },
  );
}

const REPAIR_USAGE = "usage: devd machine repair <alias>\n";

/**
 * `devd machine repair <alias>`: runs the one repair for the health reason of a worker, on HQ.
 * `old-version` syncs the worker with `syncMachineLocked`; `disk-critical` runs the installed
 * cleanup once with `--apply` and the settings of the cron line, then reads the disk itself
 * and stores whether it is still critical (a failed read counts as critical). Stores
 * `machine.repair` with the result. The tick starts it detached after it stored the start.
 */
async function repair(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([z.string().min(1)]));
  if (!parsed.ok) {
    deps.err(`devd machine repair: ${parsed.error}\n${REPAIR_USAGE}`);
    return EXIT_USAGE;
  }
  if (hqCallFor(deps) !== null) {
    deps.err("devd machine repair runs on HQ\n");
    return EXIT_USAGE;
  }
  const [alias] = parsed.value.positionals;
  const home = devdHome(deps.env);
  const loaded = loadConfigWarn(join(home, "config.json"));
  if (!loaded.ok) {
    deps.err(`${describeConfigError(loaded.error)}\n`);
    return EXIT_USAGE;
  }
  const config = loaded.value.config;
  if (alias === HQ_MACHINE || config.machines?.[alias] === undefined) {
    deps.err(`devd machine repair: ${alias} is not a listed worker\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config, deps.clock);
  if (!store.ok) {
    deps.err(`devd machine repair: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    return await repairLocked(alias, config, store.value, home, deps);
  } finally {
    store.value.close();
  }
}

type Ended = Record<string, string | boolean>;

/** The repair of `old-version`: the sync of the worker, as the spawn runs it. */
async function repairVersion(
  alias: string,
  config: Config,
  store: Store,
  transport: Transport,
  home: string,
  deps: CliDeps,
): Promise<Ended> {
  const synced = await syncMachineLocked(
    alias,
    deps.version ?? VERSION,
    {
      transport,
      store,
      rejected: rejectedVersions(store),
      pluginId: config.release?.plugin_id,
      releaseRepo: deps.env.DEVD_RELEASE_REPO || config.release?.repo,
    },
    { lockDir: join(home, "locks"), clock: deps.clock },
  );
  const result = await withProjectKeys(alias, synced, transport, home);
  return { ok: !result.startsWith("failed") && !result.startsWith("skipped"), detail: result };
}

/**
 * The repair of `disk-critical`: one run of the installed cleanup with the settings of the cron
 * line. The reading after the run judges it, also when it equals the one before; a failed read
 * counts as critical.
 */
async function repairDisk(
  alias: string,
  config: Config,
  store: Store,
  transport: Transport,
): Promise<Ended> {
  const disk = config.machines?.[alias]?.disk;
  const ran = await runCleanup(alias, transport, disk, config.cleanup ?? {}, fleetInstall(config));
  const reading = await readWorkerDisk(transport, alias);
  const critical = reading === null || isDiskCritical(reading, disk);
  if (reading !== null)
    recordDiskReading(store, alias, reading.percent, reading.availableBytes, critical);
  return { ok: ran.ok, detail: ran.detail, still_critical: critical };
}

async function repairLocked(
  alias: string,
  config: Config,
  store: Store,
  home: string,
  deps: CliDeps,
): Promise<number> {
  const health = healthOf(store, alias);
  const reason = health.reason;
  if (health.state === "ok" || (reason !== "old-version" && reason !== "disk-critical")) {
    deps.err(`devd machine repair: ${alias} has nothing to repair (${health.state})\n`);
    return EXIT_FAIL;
  }
  const at = { machine: alias, incident: health.incident, reason };
  // The tick stores the start before it runs this command; a run by hand stores its own. The
  // claim is stored in the same step as its check, so a repair runs at most once for a reason.
  const claimed = store.atomicallyNow(() => {
    const known = repairOf(store, alias, health.incident, reason);
    if (known.claimed || known.end !== null) return false;
    if (known.start === null) store.appendEvent(REPAIR_EVENT, { ...at, phase: "start" });
    store.appendEvent(REPAIR_EVENT, { ...at, phase: "run" });
    return true;
  });
  if (!claimed) {
    deps.err(`devd machine repair: ${alias} already had its one repair for ${reason}\n`);
    return EXIT_FAIL;
  }
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const transport =
    deps.transport ??
    machineTransport({
      machines: () => {
        const now = loadConfigWarn(join(home, "config.json"));
        return now.ok ? (now.value.config.machines ?? {}) : {};
      },
      home,
      clock: deps.clock,
      logger,
      exec: deps.exec,
    });
  const ended =
    reason === "old-version"
      ? await repairVersion(alias, config, store, transport, home, deps)
      : await repairDisk(alias, config, store, transport);
  store.appendEvent(REPAIR_EVENT, { ...at, phase: "end", ...ended });
  deps.out(`${alias}: ${reason}: ${String(ended.detail)}\n`);
  return ended.ok === true ? EXIT_OK : EXIT_FAIL;
}

const SYNC_USAGE =
  "usage: devd machine sync [<version>] [--attempt <id>] [--cleanup-only]\n       devd machine sync --local\n";

/** `devd machine sync`: HQ first, then each machine in alias order; stops short when HQ fails. */
async function sync(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    {
      attempt: { type: "string" },
      local: { type: "boolean" },
      "cleanup-only": { type: "boolean" },
    },
    z.strictObject({
      attempt: z.string().min(1).optional(),
      local: z.boolean().optional(),
      "cleanup-only": z.boolean().optional(),
    }),
    z.array(z.string().min(1)).max(1),
  );
  if (!parsed.ok) {
    deps.err(`devd machine sync: ${parsed.error}\n${SYNC_USAGE}`);
    return EXIT_USAGE;
  }
  if (parsed.value.flags.local === true) {
    if (parsed.value.positionals.length > 0 || parsed.value.flags.attempt !== undefined) {
      deps.err(`devd machine sync: --local takes no version and no --attempt\n${SYNC_USAGE}`);
      return EXIT_USAGE;
    }
    return syncLocal(deps);
  }
  const version = parsed.value.positionals[0] ?? deps.version ?? VERSION;
  if (!isSyncVersion(version)) {
    deps.err(`devd machine sync: "${version}" is not a version like 1.2.3\n${SYNC_USAGE}`);
    return EXIT_USAGE;
  }
  if (hqCallFor(deps) !== null) {
    deps.err("devd machine sync runs on HQ\n");
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const loadedConfig = loadConfigWarn(join(home, "config.json"));
  if (!loadedConfig.ok) {
    deps.err(`${describeConfigError(loadedConfig.error)}\n`);
    return EXIT_USAGE;
  }
  for (const w of loadedConfig.value.warnings) deps.err(`devd machine sync: warning: ${w}\n`);
  const config = ok(loadedConfig.value.config);
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd machine sync: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    if (parsed.value.flags["cleanup-only"] === true)
      return await syncCleanupOnly(config.value, store.value, home, deps);
    return await syncLocked(
      version,
      parsed.value.flags.attempt ?? null,
      config.value,
      store.value,
      deps,
    );
  } finally {
    store.value.close();
  }
}

/**
 * `devd machine sync --local`: installs the cleanup script and its cron entries on this machine
 * only, with the code that the full sync uses. It needs no store, no lock and no HQ role, so
 * `scripts/install.sh` can run it on any machine. A machine with no config gets the defaults.
 */
async function syncLocal(deps: CliDeps): Promise<number> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const env = Object.fromEntries(
    Object.entries(deps.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  const transport =
    deps.transport ??
    localTransport({
      clock: deps.clock,
      logger: new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock),
      exec: deps.exec,
      env,
    });
  const result = await installCleanup(
    HQ_MACHINE,
    transport,
    config.value.cleanup?.interval_hours,
    hqDisk(config.value),
    config.value.cleanup ?? {},
    fleetInstall(config.value),
  );
  deps.out(`cleanup: ${result}\n`);
  return result.startsWith("failed") ? EXIT_FAIL : EXIT_OK;
}

/**
 * After a worker's devd sync that did not fail, copies HQ's `teams` and `card_team` to it, also
 * when its devd already matched. A key that still differs fails the result and names it.
 */
async function withProjectKeys(
  alias: string,
  result: string,
  transport: Transport,
  home: string,
): Promise<string> {
  if (alias === HQ_MACHINE || result.startsWith("failed") || result.startsWith("skipped"))
    return result;
  let hq: unknown;
  try {
    hq = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  } catch {
    return `failed: cannot read HQ's config to copy teams and card_team`;
  }
  const keys = await syncProjectKeys(transport, alias, hq);
  return keys.mismatches.length === 0 ? result : `failed: ${keys.mismatches.join("; ")}`;
}

/** `--cleanup-only`: installs the cleanup on HQ and each machine with this binary's script. */
async function syncCleanupOnly(
  config: Config,
  store: Store,
  home: string,
  deps: CliDeps,
): Promise<number> {
  const failed = await installCleanups(config, store, hqTransport(config, home, deps), [], deps);
  return failed ? EXIT_FAIL : EXIT_OK;
}

async function syncLocked(
  version: string,
  attempt: string | null,
  config: Config,
  store: Store,
  deps: CliDeps,
): Promise<number> {
  const home = devdHome(deps.env);
  {
    const lockDir = join(home, "locks");
    mkdirSync(lockDir, { recursive: true });
    const lock = await acquireLock(
      join(lockDir, "machine-sync.lock"),
      { timeoutMs: 0 },
      { clock: deps.clock },
    );
    if (!lock.ok) {
      if (lock.error.kind === "held") {
        deps.out("machine sync already running\n");
        return EXIT_OK;
      }
      deps.err(`devd machine sync: ${describeLockError(lock.error)}\n`);
      return EXIT_FAIL;
    }
    try {
      const transport = hqTransport(config, home, deps);
      const results: { machine: string; result: string }[] = [];
      for (const alias of releaseMachines(config)) {
        const hqFailed = results[0]?.result.startsWith("failed") === true;
        const synced =
          alias !== HQ_MACHINE && hqFailed
            ? "skipped (HQ failed)"
            : await syncMachineLocked(
                alias,
                version,
                {
                  transport,
                  store,
                  rejected: rejectedVersions(store),
                  pluginId: config.release?.plugin_id,
                  releaseRepo: deps.env.DEVD_RELEASE_REPO || config.release?.repo,
                },
                { lockDir, clock: deps.clock },
              );
        const result = await withProjectKeys(alias, synced, transport, home);
        results.push({ machine: alias, result });
        deps.out(`${alias}: ${result}\n`);
      }
      const cleanupFailed = await installCleanupsOf(
        version,
        config,
        store,
        transport,
        results,
        deps,
      );
      store.appendEvent("machine.sync", {
        version,
        attempt,
        results,
      });
      return cleanupFailed || results.some((r) => r.result.startsWith("failed"))
        ? EXIT_FAIL
        : EXIT_OK;
    } finally {
      lock.value.release();
    }
  }
}

/** The transport that reaches HQ and each machine of the config. */
function hqTransport(config: Config, home: string, deps: CliDeps): Transport {
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  return (
    deps.transport ??
    machineTransport({
      machines: () => {
        const now = loadConfigWarn(join(home, "config.json"));
        return now.ok ? (now.value.config.machines ?? {}) : {};
      },
      home,
      clock: deps.clock,
      logger,
      exec: deps.exec,
    })
  );
}

/**
 * Installs the cleanup with the script of `version`. A release sync runs in the process of the
 * version before it, and that process holds the old script, so when the versions differ the
 * installed binary of `version` does the install (`--cleanup-only`). With no such binary on HQ
 * the install runs in this process.
 */
async function installCleanupsOf(
  version: string,
  config: Config,
  store: Store,
  transport: Transport,
  results: readonly { machine: string; result: string }[],
  deps: CliDeps,
): Promise<boolean> {
  const bin = join(devdHome(deps.env), "bin", version, "devd");
  if (version === (deps.version ?? VERSION) || !existsSync(bin)) {
    return installCleanups(config, store, transport, results, deps);
  }
  const res = await (deps.exec ?? run)(
    {
      cmd: bin,
      args: ["machine", "sync", version, "--cleanup-only"],
      cwd: devdHome(deps.env),
      purpose: "machine sync: install the cleanup with the script of the new version",
      timeoutMs: CLEANUP_ONLY_TIMEOUT_MS,
    },
    { clock: deps.clock, logger: new MemoryLogger(deps.clock) },
  );
  if (res.ok && res.value.exitCode === 0) return false;
  const why = res.ok ? `exit ${res.value.exitCode}` : describeRunError(res.error);
  deps.out(`cleanup: failed (${why})\n`);
  return true;
}

const CLEANUP_ONLY_TIMEOUT_MS = 300_000;

/**
 * Installs the cleanup on HQ and on every configured machine, whatever `release.sync_machines`
 * says: the cleanup is not part of a release. A machine that is stopped, or that the sync just
 * found failed or skipped, is left for the next sync. True when an install failed (it says so).
 */
async function installCleanups(
  config: Config,
  store: Store,
  transport: Transport,
  results: readonly { machine: string; result: string }[],
  deps: CliDeps,
): Promise<boolean> {
  const aliases = [HQ_MACHINE, ...Object.keys(config.machines ?? {}).sort()];
  let failed = false;
  for (const alias of new Set(aliases)) {
    const power = store.getMachinePower(alias)?.state;
    if (power === "stopped" || power === "stopping") continue;
    const result = results.find((r) => r.machine === alias)?.result ?? "";
    if (result.startsWith("failed") || result.startsWith("skipped")) continue;
    const cleanup = await installCleanup(
      alias,
      transport,
      config.cleanup?.interval_hours,
      alias === HQ_MACHINE ? hqDisk(config) : config.machines?.[alias]?.disk,
      config.cleanup ?? {},
      fleetInstall(config),
    );
    if (!cleanup.startsWith("failed")) continue;
    deps.out(`${alias}: cleanup ${cleanup}\n`);
    failed = true;
  }
  return failed;
}

const BOOTSTRAP_USAGE =
  "usage: devd machine bootstrap <alias> [--hq-host <host>] [--hq-port <n>]\n";

/** `devd init` on the worker: a tool is missing; only the claude login is missing. */
const INIT_MISSING = 10;
const INIT_LOGIN = 11;
/** The exit code of `devd machine bootstrap` when the worker is still logged out of claude. */
const EXIT_BOOTSTRAP_LOGIN = 11;

const INIT_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_S = 10;
/** The key the worker uses to reach HQ, and its place on the worker. */
const WORKER_KEY = ".devd/hq_ed25519";

/** The remote shell finds `devd` and `claude` in `~/.local/bin`, as a session does. */
const WITH_LOCAL_BIN = 'PATH="$HOME/.local/bin:$PATH"; exec "$@"';
/** The same, with the session secret read from stdin: the form a call with a secret takes. */
const WITH_SECRET_ON_STDIN =
  'PATH="$HOME/.local/bin:$PATH"; IFS= read -r DEVD_SESSION_SECRET && export DEVD_SESSION_SECRET && exec "$@"';

/**
 * The script that `command=` in HQ's `authorized_keys` runs for a worker's key. It runs the
 * client's command only when it is the exact shape `devd` sends for a call to `devd` on HQ:
 * the reachability probe `true`, or one of two known wrappers, `env` with `DEVD_` assignments, then `devd` with quoted words.
 */
export function gateScript(): string {
  const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const heads = [WITH_LOCAL_BIN, WITH_SECRET_ON_STDIN].map(
    (script) => `printf 'devd-remote-started\\n' >&2; 'sh' '-c' '${script}' 'sh' 'env'`,
  );
  const word = `'([^']|'\\\\'')*'`;
  const rest = `^( 'DEVD_[A-Z_]*=([^']|'\\\\'')*')* 'devd'( ${word})*$`;
  const ping = `^( 'DEVD_[A-Z_]*=([^']|'\\\\'')*')* 'devd' 'hq-store' 'ping' '\\{\\}'$`;
  const proven = ` '(DEVD_SESSION_ID|DEVD_HQ_KEY)=([^']|'\\\\'')`;
  return [
    "#!/bin/sh",
    "# Written by devd machine bootstrap: lets a worker's key run `devd` on this machine, nothing else.",
    "c=$SSH_ORIGINAL_COMMAND",
    ...heads.flatMap((head, i) => [
      `h${i}="${head.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`")}"`,
    ]),
    "export LC_ALL=C",
    `[ "$c" = "printf 'devd-remote-started\\\\n' >&2; 'true'" ] && exec sh -c "$c"`,
    'for h in "$h0" "$h1"; do',
    '  case "$c" in',
    '    "$h"*)',
    `      rest=\${c#"$h"}`,
    `      if printf '%s' "$rest" | tr '\\n' '\\001' | grep -Eq ${shellQuote(rest)}; then`,
    // A second layer: HQ's devd decides. An `env` call names a session or an HQ key, except the
    // exact ping of `devd doctor`. Only the assignments before `devd` count.
    `        if printf '%s' "$rest" | grep -Eq ${shellQuote(ping)}; then exec sh -c "$c"; fi`,
    `        pre=\${rest%%" 'devd'"*}`,
    `        if printf '%s' "$pre" | grep -Eq ${shellQuote(proven)}; then exec sh -c "$c"; fi`,
    "      fi;;",
    "  esac",
    "done",
    "echo 'devd gate: only devd may run here' >&2",
    "exit 126",
    "",
  ].join("\n");
}

/** What HQ's own sshd is reached by: the address the call came in on, else this host's name. */
function hqSshSettings(
  flags: Record<string, unknown>,
  deps: CliDeps,
): { host: string; port: number; user: string } {
  const conn = (deps.env.SSH_CONNECTION ?? "").split(" ");
  const host =
    typeof flags["hq-host"] === "string" ? flags["hq-host"] : conn[2] || hostname() || "localhost";
  const port =
    typeof flags["hq-port"] === "string"
      ? (parsePort(flags["hq-port"]) ?? 22)
      : (parsePort(conn[3]) ?? 22);
  const user = deps.env.USER || deps.env.LOGNAME || userInfo().username;
  return { host, port, user };
}

type Exec = (
  argv: string[],
  what: string,
  opts?: { timeoutMs?: number; stdin?: string },
) => Promise<{ exitCode: number | null; stdout: string; stderr?: string }>;

/** True when HQ's gate script is the text this binary writes. */
function gateCurrent(hqHome: string): boolean {
  const gate = join(hqHome, "hq-gate.sh");
  return existsSync(gate) && readFileSync(gate, "utf8") === gateScript();
}

/** Appends the worker's key to HQ's `authorized_keys`, restricted to the gate script. */
function authorizeKey(hqHome: string, pub: string, alias: string): void {
  const [type, blob] = pub.trim().split(/\s+/);
  if (type !== "ssh-ed25519" || blob === undefined || !/^[A-Za-z0-9+/=]+$/.test(blob))
    throw new Refusal("key", `the worker printed no ed25519 public key`);
  const gate = join(hqHome, "hq-gate.sh");
  if (/["\n]/.test(gate)) throw new Refusal("key", `${gate} cannot be named in authorized_keys`);
  if (!gateCurrent(hqHome)) {
    mkdirSync(hqHome, { recursive: true });
    writeFileSync(gate, gateScript(), { mode: 0o755 });
    chmodSync(gate, 0o755);
  }
  const ssh = join(dirname(hqHome), ".ssh");
  const file = join(ssh, "authorized_keys");
  mkdirSync(ssh, { recursive: true, mode: 0o700 });
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text.split("\n");
  const restricted = `command="${gate}",restrict `;
  const mine = lines.filter((line) => line.split(/\s+/).includes(blob));
  if (mine.length > 0 && mine.every((line) => line.startsWith(restricted))) return;
  const line = `${restricted}${type} ${blob} devd-worker-${alias.replace(/[^A-Za-z0-9._-]/g, "_")}`;
  // A line that holds this key without the restriction is replaced, so the key never runs more than the gate.
  const kept = lines.filter((l) => l !== "" && !mine.includes(l));
  writeFileSync(file, `${[...kept, line].join("\n")}\n`, { mode: 0o600 });
}

/** Puts the `hq` block into the worker's `~/.devd/config.json` unless it is already there. */
async function writeHqBlock(
  exec: Exec,
  hq: { host: string; port: number; user: string },
): Promise<void> {
  const read = await exec(
    [
      "sh",
      "-c",
      'printf "%s\\n" "$HOME"; f="$HOME/.devd/config.json"; if [ -f "$f" ]; then cat "$f"; fi',
    ],
    "config",
  );
  if (read.exitCode !== 0) throw new Refusal("config", "the worker's config.json cannot be read");
  // The key is named by its full path on the worker: a config reader need not expand `~`.
  const newline = read.stdout.indexOf("\n");
  const workerHome = read.stdout.slice(0, Math.max(newline, 0)).trim();
  if (!workerHome.startsWith("/")) throw new Refusal("config", "the worker's home is not known");
  const text = read.stdout.slice(newline + 1);
  const block = { host: hq.host, user: hq.user, key: `${workerHome}/${WORKER_KEY}`, port: hq.port };
  let current: Record<string, unknown> = {};
  if (text.trim() !== "") {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Refusal("config", "the worker's config.json is not valid JSON");
    }
    const parsed = RawConfig.safeParse(json);
    if (!parsed.success) throw new Refusal("config", "the worker's config.json is not an object");
    current = parsed.data;
  }
  const had = RawConfig.safeParse(current.hq);
  if (
    had.success &&
    JSON.stringify(Object.entries(had.data).sort()) === JSON.stringify(Object.entries(block).sort())
  )
    return;
  const write = await exec(
    [
      "sh",
      "-c",
      'd="$HOME/.devd"; f="$d/config.json"; t="$f.bootstrap.tmp"; mkdir -p "$d" && { [ ! -f "$f" ] || cp -p "$f" "$t"; } && cat > "$t" && mv "$t" "$f"',
    ],
    "config",
    { stdin: `${JSON.stringify({ ...current, hq: block }, null, 2)}\n` },
  );
  if (write.exitCode !== 0) throw new Refusal("config", "the worker's config.json was not written");
}

function waitForEnter(deps: CliDeps): Promise<void> {
  if (deps.waitEnter !== undefined) return deps.waitEnter();
  return new Promise((done) => {
    const reader = createInterface({ input: process.stdin });
    reader.on("line", () => {
      reader.close();
      done();
    });
    reader.on("close", done);
  });
}

type Ctx = {
  alias: string;
  exec: Exec;
  deps: CliDeps;
  /** Runs `fn` with HQ's store, for the port range of a clone gate. */
  withStore: <T>(fn: (store: Store) => T) => T;
};

/** devd at HQ's version, by the install step of `devd machine sync`. */
async function installDevd(
  c: Ctx,
  transport: Transport,
  config: Config,
  home: string,
  version: string,
): Promise<void> {
  const store = Store.openIn(home, config, c.deps.clock);
  if (!store.ok) throw new Refusal("store", describeStoreError(store.error));
  let installed: string;
  try {
    installed = await syncMachineLocked(
      c.alias,
      version,
      {
        transport,
        store: store.value,
        pluginId: config.release?.plugin_id,
        releaseRepo: c.deps.env.DEVD_RELEASE_REPO || config.release?.repo,
      },
      { lockDir: join(home, "locks"), clock: c.deps.clock },
    );
  } finally {
    store.value.close();
  }
  if (!installed.startsWith("ok ") && !installed.startsWith("installed "))
    throw new Refusal("devd", installed);
}

/** The tools: only the exit code of `devd init` on the worker decides. */
async function checkTools(c: Ctx): Promise<void> {
  const init = await c.exec(["sh", "-c", WITH_LOCAL_BIN, "sh", "devd", "init"], "init", {
    timeoutMs: INIT_TIMEOUT_MS,
  });
  if (init.exitCode === INIT_MISSING) {
    const commands = init.stdout.split("\n").filter((l) => l.startsWith("install "));
    throw new Refusal(
      "tools",
      `a tool is missing on ${c.alias}; run these there, then bootstrap again:\n${commands.join("\n")}`,
    );
  }
  if (init.exitCode !== 0 && init.exitCode !== INIT_LOGIN)
    throw new Refusal("init", `devd init on the worker exited ${init.exitCode}; run it there`);
}

/** The return path: a key made on the worker, and the hq block that names it. */
async function returnPath(
  c: Ctx,
  hq: { host: string; port: number; user: string },
  home: string,
  path: string,
): Promise<void> {
  const have = await c.exec(["sh", "-c", 'test -f "$HOME/.devd/hq_ed25519"'], "key");
  if (have.exitCode !== 0) {
    const made = await c.exec(
      [
        "sh",
        "-c",
        'mkdir -p "$HOME/.devd" && ssh-keygen -q -t ed25519 -N "" -C devd-hq -f "$HOME/.devd/hq_ed25519"',
      ],
      "key",
    );
    if (made.exitCode !== 0) throw new Refusal("key", "ssh-keygen failed on the worker");
  }
  const pub = await c.exec(["sh", "-c", 'cat "$HOME/.devd/hq_ed25519.pub"'], "key");
  if (pub.exitCode !== 0) throw new Refusal("key", "the worker's public key cannot be read");
  mkdirSync(home, { recursive: true });
  const lock = await acquireLock(
    `${path}.lock`,
    { timeoutMs: LOCK_TIMEOUT_MS },
    { clock: c.deps.clock },
  );
  if (!lock.ok) throw new Refusal("lock", describeLockError(lock.error));
  try {
    authorizeKey(home, pub.stdout, c.alias);
    await writeHqBlock(c.exec, hq);
  } finally {
    lock.value.release();
  }
}

/** The login: `claude auth status` by its exit code; the user logs in on the worker. */
async function loginStep(c: Ctx): Promise<boolean> {
  const loggedIn = async () =>
    (
      await c.exec(
        ["sh", "-c", 'PATH="$HOME/.local/bin:$PATH"; exec claude auth status >/dev/null 2>&1'],
        "login",
      )
    ).exitCode === 0;
  if (await loggedIn()) return true;
  c.deps.out(`run on ${c.alias}, then press Enter here:\nclaude auth login\n`);
  await waitForEnter(c.deps);
  return loggedIn();
}

const STEPS_FILE = '"$HOME/.devd/bootstrap-steps.json"';
const CLONE_TIMEOUT_MS = 10 * 60_000;
const SETUP_TIMEOUT_MS = 30 * 60_000;

/** The names of the steps that passed on the worker; a file that is absent or unreadable lists none. */
async function readSteps(c: Ctx): Promise<Set<string>> {
  const read = await c.exec(
    ["sh", "-c", `f=${STEPS_FILE}; if [ -f "$f" ]; then cat "$f"; fi`],
    "steps",
  );
  const list = z.array(z.string()).safeParse(
    (() => {
      try {
        return JSON.parse(read.stdout);
      } catch {
        return null;
      }
    })(),
  );
  return new Set(list.success ? list.data : []);
}

async function writeSteps(c: Ctx, steps: ReadonlySet<string>): Promise<void> {
  const write = await c.exec(
    [
      "sh",
      "-c",
      `f=${STEPS_FILE}; mkdir -p "$(dirname "$f")" && cat > "$f.tmp" && mv "$f.tmp" "$f"`,
    ],
    "steps",
    { stdin: `${JSON.stringify([...steps])}\n` },
  );
  if (write.exitCode !== 0) throw new Refusal("steps", "the worker's step list was not written");
}

/**
 * Runs one step unless it is listed as passed and its check still holds. A step that throws is
 * not listed, so a rerun runs it again. The list is written after each pass.
 */
async function step(
  c: Ctx,
  steps: Set<string>,
  name: string,
  check: () => Promise<boolean>,
  action: () => Promise<void>,
): Promise<boolean> {
  if (steps.has(name)) {
    if (await check()) return false;
    // A check that no longer holds un-lists the step, so a failed rerun leaves it unlisted.
    steps.delete(name);
  }
  try {
    await action();
  } catch (e) {
    if (e instanceof Refusal && e.check !== name)
      throw new Refusal(name, `${e.check}: ${e.message}`);
    throw e;
  }
  steps.add(name);
  await writeSteps(c, steps);
  return true;
}

type Checkout = {
  project: string;
  remote: string;
  path: string;
  /** HQ's repo config of the project: its commands and release block, kept exactly. */
  config: RepoConfig;
};

/** `git remote get-url origin` of HQ's clone of the project: the URL the worker clones. */
async function hqRemote(project: string, repo: string, deps: CliDeps): Promise<string> {
  if (!isAbsolute(repo))
    throw new Refusal(project, `repo "${repo}" is not a path on HQ, so it has no remote`);
  const res = await (deps.exec ?? run)(
    {
      cmd: "git",
      args: ["-C", repo, "remote", "get-url", "origin"],
      cwd: repo,
      purpose: "bootstrap: read the remote of the project",
      timeoutMs: SSH_TIMEOUT_MS,
    },
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  if (!res.ok) throw new Refusal(project, describeRunError(res.error));
  const url = res.value.stdout.trim();
  if (res.value.exitCode !== 0 || url === "")
    throw new Refusal(project, `${repo} has no origin remote`);
  return url;
}

/** True when the machine has a non-empty repos list and it has no key for the project. */
function unlisted(
  machine: { repos?: Record<string, string[]> | undefined } | undefined,
  project: string,
) {
  const listed = Object.keys(machine?.repos ?? {});
  return listed.length > 0 && !listed.includes(project);
}

/**
 * The clone and the repo-config call of each project of HQ's config: the remote of HQ's clone,
 * the worker's own path (the machine list's, else under the worker's home) and the gate
 * commands of HQ's repo config for the project.
 */
async function checkoutsOf(c: Ctx, config: Config): Promise<Checkout[]> {
  const machine = config.machines?.[c.alias];
  const out: Checkout[] = [];
  let home: string | null = null;
  for (const [project, entry] of Object.entries(config.projects ?? {})) {
    if (unlisted(machine, project)) {
      c.deps.out(`checkout: ${project} skipped on ${c.alias}: not in its repos list\n`);
      continue;
    }
    const remote = await hqRemote(project, entry.repo, c.deps);
    const loaded = loadRepoConfig(repoConfigPath(entry.repo, join(entry.repo, ".git")));
    if (!loaded.ok) throw new Refusal(project, describeConfigError(loaded.error));
    const rc = loaded.value;
    let path = machine?.repos?.[project]?.[0];
    if (path === undefined) {
      if (home === null) {
        const read = await c.exec(["sh", "-c", 'printf "%s" "$HOME"'], "home");
        home = read.stdout.trim();
        if (!home.startsWith("/")) throw new Refusal("home", "the worker's home is not known");
      }
      path = `${home}/devd-repos/${project}`;
    }
    out.push({ project, remote, path, config: rc });
  }
  return out;
}

/** The text of the worker's repo config file. */
function repoConfigText(config: Record<string, unknown>): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Writes the worker's repo config file: the whole text, through a temp file and a rename. */
async function writeRepoConfig(c: Ctx, k: Checkout, config: Record<string, unknown>) {
  const file = `${k.path}/.devd/config.json`;
  const write = await c.exec(
    ["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1.tmp" && mv "$1.tmp" "$1"', "sh", file],
    "repo-config",
    { stdin: repoConfigText(config) },
  );
  if (write.exitCode !== 0)
    throw new Refusal("repo-config", `the repo config of ${k.project} was not written`);
}

/** The clone of a project on the worker, HQ's repo config in it, and its worktree setup. */
async function checkoutSteps(c: Ctx, steps: Set<string>, k: Checkout): Promise<void> {
  const cloned = async () =>
    (await c.exec(["git", "-C", k.path, "rev-parse", "--git-dir"], "clone")).exitCode === 0;
  await step(c, steps, `clone:${k.project}`, cloned, async () => {
    if (await cloned()) return;
    const res = await c.exec(
      ["env", "GIT_TERMINAL_PROMPT=0", "git", "clone", k.remote, k.path],
      "clone",
      { timeoutMs: CLONE_TIMEOUT_MS },
    );
    if (res.exitCode !== 0)
      throw new Refusal("clone", `git clone of ${k.project} exited ${res.exitCode} on ${c.alias}`);
  });
  // HQ's exact repo config, whole through a temp file and a rename: a file that exists is complete.
  // The action writes it also over a file that the clone brought, so the slot never keeps a stale one.
  // No gate runs here: the setup step below prepares the clone, and HQ's own gate proves the suite.
  await step(
    c,
    steps,
    `repo-config:${k.project}`,
    async () =>
      (await c.exec(["test", "-f", `${k.path}/.devd/config.json`], "repo-config")).exitCode === 0,
    async () => {
      // A file with HQ's exact text is a seed that passed before its step was listed.
      const have = await c.exec(["cat", `${k.path}/.devd/config.json`], "repo-config");
      if (have.exitCode === 0 && have.stdout === repoConfigText(k.config)) return;
      await writeRepoConfig(c, k, k.config);
    },
  );
  // The worktree setup of the clone, run on the worker: its marker is the check.
  await step(
    c,
    steps,
    `setup:${k.project}`,
    async () =>
      (await c.exec(["test", "-f", `${k.path}/.devd/setup-done`], "setup")).exitCode === 0,
    async () => {
      const done = await prepareWorktree(
        k.path,
        { clock: c.deps.clock, logger: new MemoryLogger(c.deps.clock) },
        k.path,
        (argv, opts) => c.exec(argv, "setup", { timeoutMs: opts?.timeoutMs ?? SETUP_TIMEOUT_MS }),
      );
      if (!done.ok) throw new Refusal("setup", `${k.project} on ${c.alias}: ${done.error}`);
    },
  );
}

/**
 * Makes the clone of one slot on a worker, with its repo config and setup, when the clone is not
 * there yet. A clone that exists is left as it is. Any refusal is returned as the error text.
 */
export async function ensureSlotClone(
  transport: Transport,
  req: { machine: string; project: string; repoKey: string; path: string },
  config: Config,
  deps: CliDeps,
  store: Store,
): Promise<Result<void, string>> {
  const exec: Exec = async (argv, what, opts) => {
    const res = await transport.exec(req.machine, argv, {
      timeoutMs: opts?.timeoutMs ?? SSH_TIMEOUT_MS,
      ...(opts?.stdin === undefined ? {} : { stdin: opts.stdin }),
    });
    if (!res.ok) throw new Refusal(what, `ssh failed: ${res.error.kind}`);
    return res.value;
  };
  const c: Ctx = { alias: req.machine, exec, deps, withStore: (fn) => fn(store) };
  try {
    const entry = config.projects?.[req.project];
    if (entry === undefined) throw new Refusal(req.project, "not a project in the config");
    const repo = entry.repos?.[req.repoKey]?.path ?? entry.repo;
    const remote = await hqRemote(req.project, repo, deps);
    const loaded = loadRepoConfig(repoConfigPath(repo, join(repo, ".git")));
    if (!loaded.ok) throw new Refusal(req.project, describeConfigError(loaded.error));
    await checkoutSteps(c, await readSteps(c), {
      project: req.project,
      remote,
      path: req.path,
      config: loaded.value,
    });
    return ok(undefined);
  } catch (e) {
    if (e instanceof Refusal) return err(`${e.check}: ${e.message}`);
    throw e;
  }
}

/** `machines.<alias>.engineers`: false at the start of every run, true when every step passed. */
async function setEngineers(
  home: string,
  path: string,
  alias: string,
  deps: CliDeps,
  value: boolean,
): Promise<void> {
  await editConfig(home, path, deps, (raw) => {
    const machines = RawMachines.safeParse(raw.machines);
    const entry = machines.success ? RawMachines.safeParse(machines.data[alias]) : null;
    if (!machines.success || entry === null || !entry.success)
      throw new Refusal("config", `${alias} is not listed`);
    return {
      ...raw,
      machines: { ...machines.data, [alias]: { ...entry.data, engineers: value } },
    };
  });
}

/**
 * The return path answers: the worker's own key reaches HQ's gate, which runs the reachability
 * probe `true` for it and nothing else.
 */
const RETURN_CHECK =
  'k="$HOME/.devd/hq_ed25519"; test -f "$k" && exec timeout 30 ssh -i "$k" -p "$1" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$HOME/.devd/known_hosts" -o ConnectTimeout=10 "$2" "$3" >/dev/null 2>&1';

/**
 * The worker's `hq` block names this HQ endpoint and the worker's key, and the key reaches HQ's
 * gate. A missing or stale block, or a key HQ does not accept, fails the check.
 */
async function returnPathHolds(
  c: Ctx,
  hq: { host: string; port: number; user: string },
): Promise<boolean> {
  const read = await c.exec(
    [
      "sh",
      "-c",
      'printf "%s\\n" "$HOME"; f="$HOME/.devd/config.json"; if [ -f "$f" ]; then cat "$f"; fi',
    ],
    "return-path",
  );
  const newline = read.stdout.indexOf("\n");
  const workerHome = read.stdout.slice(0, Math.max(newline, 0)).trim();
  let json: unknown = null;
  try {
    json = JSON.parse(read.stdout.slice(newline + 1));
  } catch {
    return false;
  }
  const block = z
    .looseObject({
      hq: z.looseObject({
        host: z.string(),
        user: z.string(),
        key: z.string(),
        port: z.number(),
      }),
    })
    .safeParse(json);
  if (
    !block.success ||
    block.data.hq.host !== hq.host ||
    block.data.hq.user !== hq.user ||
    block.data.hq.port !== hq.port ||
    block.data.hq.key !== `${workerHome}/${WORKER_KEY}`
  )
    return false;
  return holds(c, "return-path", RETURN_CHECK, [
    String(hq.port),
    `${hq.user}@${hq.host}`,
    "printf 'devd-remote-started\\n' >&2; 'true'",
  ])();
}

/** What `workerBasics` ran: a step whose check held on the worker is skipped. */
type BasicsRan = { toolsRan: boolean; returnRan: boolean; loginRan: boolean };

/** A check on the worker: the command exits 0. */
function holds(c: Ctx, what: string, script: string, args: string[] = []): () => Promise<boolean> {
  return async () => (await c.exec(["sh", "-c", script, "sh", ...args], what)).exitCode === 0;
}

/** The tools, return path and login steps, each skipped on a rerun when its check holds. */
async function workerBasics(
  c: Ctx,
  steps: Set<string>,
  hq: { host: string; port: number; user: string },
  home: string,
  path: string,
): Promise<BasicsRan> {
  const toolsRan = await step(
    c,
    steps,
    "tools",
    holds(
      c,
      "tools",
      `PATH="$HOME/.local/bin:$PATH"; tmux -V >/dev/null 2>&1 || exit 1; for t in git gh bun claude; do "$t" --version >/dev/null 2>&1 || exit 1; done\n${sandboxCheckScript()}`,
    ),
    () => checkTools(c),
  );
  const returnRan = await step(
    c,
    steps,
    "return-path",
    // A gate script of an older devd is stale: the step runs again and rewrites it.
    async () => gateCurrent(home) && (await returnPathHolds(c, hq)),
    () => returnPath(c, hq, home, path),
  );
  const loginRan = await step(
    c,
    steps,
    "login",
    holds(c, "login", 'PATH="$HOME/.local/bin:$PATH"; exec claude auth status >/dev/null 2>&1'),
    async () => {
      if (!(await loginStep(c))) throw new LoggedOut();
    },
  ).catch((e) => {
    if (!(e instanceof LoggedOut)) throw e;
    return false;
  });
  return { toolsRan, returnRan, loginRan };
}

/** The lines of the first part of the bootstrap output; a step that did not run says so. */
function basicsReport(
  now: { version: string; hq: string; login: boolean },
  ran: BasicsRan,
): string {
  const note = (did: boolean) => (did ? "" : " (skipped: check holds)");
  return [
    `devd: ${now.version}`,
    `tools: git tmux gh bun claude present${note(ran.toolsRan)}`,
    `hq: ${now.hq}`,
    `return key: authorized on HQ${note(ran.returnRan)}`,
    `claude login: ${now.login ? `logged in${note(ran.loginRan)}` : "logged out"}`,
    "",
  ].join("\n");
}

/**
 * `devd machine bootstrap <alias>`: HQ's route from the worker, devd at HQ's version, the
 * tools, the key back to HQ, the `hq` block, the claude login, and then each project's
 * checkout and repo config. Each passed step is listed on the worker, so a rerun skips it.
 * Only when all pass does `engineers` become true. The exit code is left in `result.code`:
 * 0, or 11 when the worker is still logged out.
 */
async function bootstrap(
  alias: string,
  flags: Record<string, unknown>,
  deps: CliDeps,
  result: { code: number },
): Promise<void> {
  const { home, path, config } = loadFor(deps);
  if (alias === HQ_MACHINE) throw new Refusal("alias", `"${HQ_MACHINE}" is this machine`);
  const entry = Object.hasOwn(config.machines ?? {}, alias) ? config.machines?.[alias] : undefined;
  if (entry === undefined) throw new Refusal("alias", `${alias} is not listed`);
  if (entry.ssh === undefined) throw new Refusal("alias", `${alias} has no ssh`);
  const target = entry.ssh;
  const hq = hqSshSettings(flags, deps);
  const version = deps.version ?? VERSION;
  const logger = new JsonlFileLogger(config.log_path ?? join(home, "devd.log"), deps.clock);
  const transport =
    deps.transport ??
    sshTransport({
      machines: () => ({ [alias]: { ssh: target } }),
      home,
      clock: deps.clock,
      logger,
      exec: deps.exec,
    });
  const exec: Exec = async (argv, what, opts) => {
    const res = await transport.exec(alias, argv, {
      timeoutMs: opts?.timeoutMs ?? SSH_TIMEOUT_MS,
      ...(opts?.stdin === undefined ? {} : { stdin: opts.stdin }),
    });
    if (!res.ok) throw new Refusal(what, `ssh failed: ${res.error.kind}`);
    return res.value;
  };
  const c: Ctx = {
    alias,
    exec,
    deps,
    withStore: (fn) => {
      const opened = Store.openIn(home, config, deps.clock);
      if (!opened.ok) throw new Refusal("store", describeStoreError(opened.error));
      try {
        return fn(opened.value);
      } finally {
        opened.value.close();
      }
    },
  };
  const hqPort = String(hq.port);

  // No Engineer goes to the worker before every step passed, a failed probe included.
  await setEngineers(home, path, alias, deps, false);
  // Before any change on the worker: it must reach HQ's ssh port, or the key is no use.
  const probe = await exec(
    [
      "timeout",
      String(PROBE_TIMEOUT_S),
      "bash",
      "-c",
      "exec 3<>/dev/tcp/$1/$2",
      "bash",
      hq.host,
      hqPort,
    ],
    "hq",
  );
  if (probe.exitCode !== 0)
    throw new Refusal("hq", `HQ ssh port not reachable from the worker (${hq.host}:${hqPort})`);

  const steps = await readSteps(c);
  const devdHere = async () => {
    const v = await exec(["sh", "-c", WITH_LOCAL_BIN, "sh", "devd", "--version"], "devd");
    return v.exitCode === 0 && versionOfOutput(v.stdout) === version;
  };
  await step(c, steps, "devd", devdHere, () => installDevd(c, transport, config, home, version));
  const { toolsRan, returnRan, loginRan } = await workerBasics(c, steps, hq, home, path);
  // The login step is listed only when it passed (or its check held).
  const login = steps.has("login");
  deps.out(
    basicsReport(
      { version, hq: `${hq.user}@${hq.host}:${hqPort}`, login },
      { toolsRan, returnRan, loginRan },
    ),
  );
  if (!login) {
    deps.err(
      `devd machine bootstrap: login: claude is logged out on ${alias}; log in, then rerun\n`,
    );
    result.code = EXIT_BOOTSTRAP_LOGIN;
    return;
  }
  for (const k of await checkoutsOf(c, config)) {
    await checkoutSteps(c, steps, k);
    deps.out(`checkout: ${k.project} at ${k.path}\n`);
  }
  await setEngineers(home, path, alias, deps, true);
  deps.out(`engineers: ${alias} enabled\n`);
}

/** The login step ended with the worker still logged out: not a refusal, exit 11. */
class LoggedOut extends Error {}

const BOOTSTRAP_FLAGS = z.strictObject({
  "hq-host": z.string().min(1).optional(),
  "hq-port": z.string().min(1).optional(),
});

const LIST_USAGE = "usage: devd machine list\n";
const DAY_MS = 24 * 60 * 60_000;
const IDLE_FLAG_MIN = 240;

/** `devd machine list`: one line per recorded machine. It only reads the store. */
async function list(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args.length > 0) {
    deps.err(`devd machine list: takes no arguments\n${LIST_USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd machine list: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const now = deps.clock.now();
    for (const row of store.value.listMachinePower()) {
      if (row.state !== "running") {
        deps.out(`${row.machine}: ${row.state}\n`);
        continue;
      }
      const idleNow =
        row.idle_since == null ? 0 : Math.max(0, Math.floor((now - row.idle_since) / 60_000));
      const idle24h = Math.floor(store.value.idleMinutes(row.machine, now - DAY_MS, now));
      const flag = idleNow > IDLE_FLAG_MIN ? " IDLE>4h" : "";
      deps.out(
        `${row.machine}: running, idle now ${idleNow} min, idle 24h ${idle24h} min${flag}\n`,
      );
    }
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}

const ALL_USAGE = [
  USAGE,
  SLOTS_USAGE,
  REMOVE_USAGE,
  SYNC_USAGE,
  REPAIR_USAGE,
  LIST_USAGE,
  BOOTSTRAP_USAGE,
].join("");

async function bootstrapCommand(args: string[], deps: CliDeps): Promise<number> {
  const result = { code: EXIT_OK };
  const code = await machineEdit(
    "bootstrap",
    BOOTSTRAP_USAGE,
    args,
    { "hq-host": { type: "string" }, "hq-port": { type: "string" } },
    BOOTSTRAP_FLAGS,
    z.tuple([z.string().min(1)]),
    deps,
    (alias, _rest, flags) => bootstrap(alias, flags, deps, result),
  );
  return code === EXIT_OK ? result.code : code;
}

export async function machineCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    deps.out(ALL_USAGE);
    return EXIT_OK;
  }
  if (args[0] === "sync") return sync(args.slice(1), deps);
  if (args[0] === "repair") return repair(args.slice(1), deps);
  if (args[0] === "list") return list(args.slice(1), deps);
  if (args[0] === "slots") return slots(args.slice(1), deps);
  if (args[0] === "remove") return remove(args.slice(1), deps);
  if (args[0] === "bootstrap") return bootstrapCommand(args.slice(1), deps);
  if (args[0] !== "add") {
    deps.err(
      `devd machine: expected "add", "slots", "remove", "sync", "repair", "list" or "bootstrap"\n${ALL_USAGE}`,
    );
    return EXIT_USAGE;
  }
  const parsed = parseCommand(args.slice(1), OPTIONS, Flags, z.tuple([z.string().min(1)]));
  if (!parsed.ok) {
    deps.err(`devd machine add: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [alias] = parsed.value.positionals;
  try {
    await add(alias, parsed.value.flags, deps);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    deps.err(`devd machine add: ${e.check}: ${e.message}\n`);
    if (e.check !== "flags") return EXIT_FAIL;
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  deps.out(`added ${alias}\n`);
  return EXIT_OK;
}
