import {
  chmodSync,
  constants,
  copyFileSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  CHIEF_DISPLAY_NAME,
  type Config,
  chiefAlone,
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  loadConfig,
  MAX_HOLD_MS,
  ownsUnsetLine,
  ownsUnsetProjects,
  parseHoldTime,
  RepoConfig,
  trackerProjectSet,
  validateConfig,
} from "../core/config.ts";
import { trackerIdSafe } from "../core/ids.ts";
import { describeLockError } from "../core/locks.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { policyLock } from "../core/policy-lock.ts";
import { err, ok, type Result } from "../core/result.ts";
import { chiefWithoutPowers, isEmRole } from "../core/role-rank.ts";
import { OWNS_KEYS, Owns, type OwnsKey, ownsValues, scopeMatch } from "../core/scope.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { SYNCED_PROJECT_KEYS, syncProjectKeys } from "../machines/config-sync.ts";
import { callerOf } from "../messages/address.ts";
import { describeCardError, type OpenConnection, openTlConnection } from "../trackers/cards.ts";
import { itemOf } from "../trackers/scope.ts";
import { describeTrackerError, type TrackerProject } from "../trackers/tracker.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { sessionProject } from "./session-project.ts";
import { cliTransport } from "./spawn.ts";

const USAGE = `usage: devd config check
       devd config set [--project <name>] <key> <value>
       devd config owns show|add|remove|check --project <name> ...

check reads the config, fails on an invalid file, warns when two projects share a tracker
project and teams and neither sets owns, and names each project that sets no owns.

owns is the scope of a project: the tracker items devd may change. An item is in scope when it
matches any one entry. devd config owns show --project <name> prints the entries.
devd config owns add|remove --project <name> <teams|projects|milestones|label> <value> changes
one entry (EM only; add asks the tracker whether the project, milestone or team exists).
devd config owns check --project <name> <id>... prints in (with the entry) or out for each item.
devd config set --project <name> owns '<json>' replaces the whole setting (EM only).

Changes one allowlisted key of a config file. Only a TL or EM session on HQ may run it.
The value is JSON when it parses, else a plain string. The new config is checked against
its schema, the old file is copied to <file>.bak-<time>, and the new text is renamed into
place. The change is logged and the owner is told.

  devd config set tick.auto_spawn true|false
  devd config set --project <name> tick.auto_spawn true|false
Global auto-spawn defaults to off. A project inherits it while its setting is absent;
project false disables that project, and project true cannot override global false.

  devd config set tick.start_without_tl true|false
With true, the tick starts a ready card without a live team lead. Default is false.

  devd config set chief_of_staff.alone true|false
With true the chief of staff is the only standing session: what is sent to a tech lead or to ops
reaches it. Needs operator.enabled true. Absent: true on a one-machine install, else false.

  devd config set chief_of_staff.display_name <name>
The name that the chief of staff session shows in the Claude app: 1 to 40 characters, letters,
digits, spaces, _ and -, starting with a letter or digit. Default: Dave. The session stays em in devd.

  devd config set block_decider.daily_usd <number above 0>
The most the decider of new blocks may spend in a UTC day. Needs block_decider in the config.

  devd config set tick.<limit> <whole number above 0>
The limits of one tick pass: tick.pass_budget_ms, tick.reads_per_pass, tick.tells_per_pass, tick.groom_ms, tick.groom_reads, tick.slow_stages_ms, tick.rows_budget_ms, tick.tracker_reserve_ms, tick.stage_reserve_ms.
Absent: the built-in default. A pass reads them as it starts. rows_budget_ms plus
stage_reserve_ms must not exceed pass_budget_ms.

  devd config set watchdog.nudge_minutes <n>
Minutes an idle Engineer may stay without progress after its one nudge before it is stopped
(positive integer; default 5).

  devd config set watchdog.idle_repeat_limit <n>
Idle stops of one card in a row after which devd parks the card and asks the EM once
(integer of at least 1; default 3).

  devd config set machines.<name>.keep_until <ISO-8601 UTC time>
The idle sweep leaves that machine running until the time. The time may be at most 4 hours
after now; a past time ends a hold early. devd never renews a hold.

  devd config set release.sync_machines '["hq","<machine>"]'
The machines a release is installed on: a JSON array of hq and names from machines; hq is required.

Verification uses verify_failure_limit from the local ~/.devd/config.json (positive integer; default 10).
Configure the machine running verification; changing HQ does not update remote machines.
`;

type ConfigTarget = "machine" | "project" | "repo";

export type ConfigSetKey = {
  readonly key: string;
  readonly target: ConfigTarget;
  /** Only an EM session may set the key. */
  readonly emOnly?: boolean;
};

/** The pattern keys: `<name>` is a machine of the config. */
const MACHINE_ENGINEERS_KEY = "machines.<name>.engineers";
const MACHINE_KEEP_UNTIL_KEY = "machines.<name>.keep_until";
const MACHINE_REPOS_KEY = "machines.<name>.repos";
const MACHINE_KEY = /^machines\.([^.]+)\.(engineers|keep_until|repos)$/;
const OLD_KEEP_KEY = /^machines\.([^.]+)\.keep_running$/;

/** The pattern key `projects.<name>.repos`: the explicit Engineer repositories of a project. */
const PROJECT_REPOS_KEY = "projects.<name>.repos";
const PROJECT_REPOS = /^projects\.([^.]+)\.repos$/;
/** The pattern key `projects.<name>.repo`: the TL checkout of a project. */
const PROJECT_REPO_KEY = "projects.<name>.repo";
const PROJECT_REPO = /^projects\.([^.]+)\.repo$/;

/** The project a `repo` or `repos` key names; a TL may write these keys of its own project. */
const repoSettingProject = (key: string): string | undefined =>
  (PROJECT_REPO.exec(key) ?? PROJECT_REPOS.exec(key))?.[1];

/** The pattern key `connections.<name>.app`: the OAuth app settings of a Linear connection. */
const CONNECTION_APP_KEY = "connections.<name>.app";
const CONNECTION_APP = /^connections\.([^.]+)\.app$/;

/** The key of the scope of a project. */
const OWNS_KEY = "owns";

/** The key that resumes a paused tick; setting it writes a `tick.resumed` event. */
const RESUME_KEY = "tick.paused";

const ENGINEER_TYPES = ["doc", "config", "bug", "feature"];
const ENGINEER_SIZES = ["small", "medium", "large"];

/** The keys `devd config set` may change. A new key needs a code change and a review. */
const DISPLAY_NAME_KEY = "chief_of_staff.display_name";

export const CONFIG_SET_KEYS: readonly ConfigSetKey[] = [
  { key: "tick.release_project", target: "machine" },
  { key: "tick.interval_seconds", target: "machine" },
  { key: "blocked.after_min", target: "machine" },
  { key: "tick.step_error_limit", target: "machine" },
  { key: "tick.step_retry_minutes", target: "machine" },
  { key: "tick.auto_spawn", target: "machine" },
  { key: "spec.rounds", target: "machine" },
  { key: RESUME_KEY, target: "machine" },
  { key: MACHINE_ENGINEERS_KEY, target: "machine" },
  { key: MACHINE_KEEP_UNTIL_KEY, target: "machine" },
  { key: CONNECTION_APP_KEY, target: "machine" },
  { key: "hook.batch_minutes.tl", target: "machine" },
  { key: "hook.batch_minutes.em", target: "machine" },
  { key: "effort.em", target: "machine" },
  { key: "effort.tl", target: "machine" },
  { key: "effort.engineer", target: "machine" },
  { key: "tracker_project", target: "project" },
  { key: "focus_epic", target: "project" },
  { key: "lead_policy", target: "project" },
  { key: "verifier_secrets", target: "project" },
  { key: "pmv_environment", target: "repo" },
  { key: "release.mode", target: "repo" },
  { key: "release.staging_command", target: "repo" },
  { key: "release.after_commits", target: "repo" },
  { key: "em.digest_interval_seconds", target: "machine" },
  { key: "em.owner_reminder_minutes", target: "machine" },
  { key: "chief_of_staff.loop_minutes", target: "machine" },
  { key: "rank.keys", target: "machine", emOnly: true },
  { key: "ask.escalate_minutes.tl", target: "machine" },
  { key: "ask.escalate_minutes.em", target: "machine" },
  { key: "ask.escalate_minutes.lead", target: "machine" },
  { key: "verify.targeted_cmd", target: "repo" },
  { key: "verify.test_globs", target: "repo" },
  { key: "owner_push.blocker_reminder_minutes", target: "machine" },
  { key: "em.quiet_start", target: "machine" },
  { key: "em.quiet_end", target: "machine" },
  { key: "em.timezone", target: "machine" },
  { key: "tick.groom_wakes_per_hour", target: "machine" },
  { key: "tick.ready_floor", target: "machine" },
  { key: "tick.groom_max_concurrent", target: "machine" },
  { key: "tick.pass_budget_ms", target: "machine" },
  { key: "tick.reads_per_pass", target: "machine" },
  { key: "tick.tells_per_pass", target: "machine" },
  { key: "tick.groom_ms", target: "machine" },
  { key: "tick.groom_reads", target: "machine" },
  { key: "tick.slow_stages_ms", target: "machine" },
  { key: "tick.rows_budget_ms", target: "machine" },
  { key: "tick.tracker_reserve_ms", target: "machine" },
  { key: "tick.stage_reserve_ms", target: "machine" },
  { key: "tick.cache_audit_minutes", target: "machine" },
  { key: "tick.cache_audit_reads", target: "machine" },
  { key: "tick.waiting_wake_min", target: "machine" },
  { key: "tick.base_red_timeout_seconds", target: "machine" },
  { key: "watchdog.nudge_minutes", target: "machine" },
  { key: "watchdog.idle_repeat_limit", target: "machine" },
  { key: "max_engineers", target: "project" },
  { key: "models.step_up", target: "machine" },
  { key: "models.engineer", target: "machine" },
  ...[
    "default",
    ...ENGINEER_TYPES.flatMap((t) => [t, ...ENGINEER_SIZES.map((s) => `${t}.${s}`)]),
  ].map((k): ConfigSetKey => ({ key: `models.engineer.${k}`, target: "machine" })),
  { key: "teams", target: "project" },
  { key: OWNS_KEY, target: "project", emOnly: true },
  { key: "card_team", target: "project" },
  { key: "card_project", target: "project" },
  { key: "card_parent_required", target: "project" },
  { key: "card_parent_default", target: "project" },
  { key: MACHINE_REPOS_KEY, target: "machine" },
  { key: PROJECT_REPOS_KEY, target: "machine" },
  { key: PROJECT_REPO_KEY, target: "machine" },
  { key: "staging_signin", target: "machine" },
  { key: "staging_logs", target: "machine" },
  { key: "retro.fix_project", target: "machine" },
  { key: "release.sync_machines", target: "machine" },
  { key: "design_doc", target: "machine" },
  { key: "tick.start_without_tl", target: "machine" },
  { key: "answerer_shadow", target: "machine" },
  { key: "chief_of_staff.alone", target: "machine" },
  { key: DISPLAY_NAME_KEY, target: "machine" },
  { key: "block_decider.daily_usd", target: "machine" },
];

/** Extra checks of a value, by key, on top of the schema. A string is the refusal. */
const VALUE_CHECKS: Readonly<Record<string, (value: Json) => string | null>> = {
  "chief_of_staff.loop_minutes": (v) =>
    typeof v === "number" && Number.isInteger(v) && v >= 5 && v <= 1440
      ? null
      : "the value must be an integer from 5 to 1440 (minutes)",
  [DISPLAY_NAME_KEY]: (v) =>
    typeof v === "string" && CHIEF_DISPLAY_NAME.test(v)
      ? null
      : "the name must be 1 to 40 characters: letters, digits, spaces, _ and -, starting with a letter or digit",
  teams: (v) => {
    const why = "the value must be a JSON array of distinct non-empty team keys";
    if (!Array.isArray(v) || v.length === 0) return why;
    const keys = v.filter((k): k is string => typeof k === "string" && k !== "");
    return keys.length !== v.length || new Set(keys).size !== keys.length ? why : null;
  },
  "verify.targeted_cmd": (v) =>
    typeof v === "string" && v.includes("{files}")
      ? null
      : "the command must contain {files}; arguments are split without shell expansion (example: env VAR=x bun test {files})",
  "verify.test_globs": (v) => {
    const why = "the value must be a non-empty JSON array of non-empty relative globs without ..";
    if (!Array.isArray(v) || v.length === 0) return why;
    const bad = v.some(
      (g) => typeof g !== "string" || g === "" || g.startsWith("/") || g.includes(".."),
    );
    return bad ? why : null;
  },
};

function valueRefusal(key: string, value: Json): string | null {
  const why = VALUE_CHECKS[key]?.(value) ?? null;
  return why === null ? null : `${key}: ${why}`;
}

/** The file steps of a write, in one object so a test can make one of them fail. */
export type ConfigFiles = {
  /** Copies `from` to `to`; fails when `to` exists. */
  readonly backup: (from: string, to: string) => void;
  /** Writes a new file that does not exist yet, with `mode`. */
  readonly writeTemp: (path: string, text: string, mode: number) => void;
  readonly rename: (from: string, to: string) => void;
  readonly remove: (path: string) => void;
};

export const REAL_CONFIG_FILES: ConfigFiles = {
  backup: (from, to) => copyFileSync(from, to, constants.COPYFILE_EXCL),
  writeTemp: (path, text, mode) => {
    writeFileSync(path, text, { flag: "wx", mode });
    chmodSync(path, mode);
  },
  rename: renameSync,
  remove: unlinkSync,
};

const Flags = z.strictObject({ project: z.string().min(1).optional() });
const Positionals = z.tuple([z.literal("set"), z.string().min(1), z.string()]);

type Json = unknown;
type Path = readonly string[];

export const isObject = (v: Json): v is Record<string, Json> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function readAt(root: Json, path: Path): Json | undefined {
  let at: Json = root;
  for (const part of path) {
    if (!isObject(at) || !Object.hasOwn(at, part)) return undefined;
    at = at[part];
  }
  return at;
}

/** Sets `path` in a copy of `root`, creating intermediate objects. Null: a step is not an object. */
function withValue(
  root: Record<string, Json>,
  path: Path,
  value: Json,
): Record<string, Json> | null {
  const [head, ...rest] = path;
  if (head === undefined) return null;
  if (rest.length === 0) return { ...root, [head]: value };
  const child = Object.hasOwn(root, head) ? root[head] : {};
  if (!isObject(child)) return null;
  const next = withValue(child, rest, value);
  return next === null ? null : { ...root, [head]: next };
}

function parseValue(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const show = (v: Json | undefined): string => (v === undefined ? "unset" : JSON.stringify(v));

/** `YYYYMMDDTHHMMSSZ` in UTC. */
function stamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function readRaw(path: string): Record<string, Json> | string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return {};
    return `${path}: cannot read: ${errorText(e)}`;
  }
  try {
    const json: Json = JSON.parse(text);
    return isObject(json) ? json : `${path}: not a JSON object`;
  } catch (e) {
    return `${path}: not valid JSON: ${errorText(e)}`;
  }
}

/** Takes the first free backup name: the time stamp, then `-2`, `-3` and so on. */
function backUp(file: string, at: number, files: ConfigFiles): string {
  const base = `${file}.bak-${stamp(at)}`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    try {
      files.backup(file, name);
      return name;
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
    }
  }
}

type Plan = {
  readonly key: string;
  readonly file: string;
  readonly shown: string;
  readonly oldValue: Json | undefined;
  readonly newValue: Json;
  readonly edited: Record<string, Json>;
  readonly project?: string | undefined;
  readonly config: Config;
  readonly home: string;
};

/** What a refusal or a no-op returns instead of a plan. */
type Early = { readonly refused: string } | { readonly unchanged: string };

function roleRefusal(role: string | undefined, key: string): string | null {
  // The owns key has its own rule: the stored role of the session decides, after the caller is
  // known, and a terminal with no session is a person (see `ownsWriteRefusal`).
  if (key === OWNS_KEY) return ownsEnvRefusal(role);
  if (role === "engineer") return "an Engineer session cannot change the config; ask the TL";
  return role === "tl" || isEmRole(role) ? null : "only a TL or EM session may change the config";
}

function emOnlyRefusal(
  entry: ConfigSetKey,
  role: string | undefined,
  operatorOn: boolean,
  alone: boolean,
): string | null {
  if (entry.key === OWNS_KEY) return null;
  return entry.emOnly === true && (!isEmRole(role) || chiefWithoutPowers(role, operatorOn, alone))
    ? `${entry.key} may be set by an EM session only`
    : null;
}

/** A comma list for `rank.keys` becomes an array; any other value is left as it is. */
function newValueOf(key: string, valueText: string): Json {
  const parsed = parseValue(valueText);
  // A name is text: `123` stays the string "123"; a quoted JSON string loses its quotes.
  if (key === DISPLAY_NAME_KEY) return typeof parsed === "string" ? parsed : valueText;
  return (key === "rank.keys" || key === "models.step_up") && typeof parsed === "string"
    ? parsed.split(",").map((k) => k.trim())
    : parsed;
}

function targetRefusal(
  entry: ConfigSetKey,
  project: string | undefined,
  config: Config,
): string | null {
  if (entry.target === "machine")
    return project === undefined ? null : `${entry.key} is a machine key; do not pass --project`;
  if (project === undefined) return `${entry.key} needs --project <name>`;
  return Object.hasOwn(config.projects ?? {}, project) ? null : `no project named ${project}`;
}

/** A refusal is one line: several problems are joined with "; ". */
const oneLine = (text: string): string => text.replaceAll("\n", "; ");

function schemaRefusal(
  entry: ConfigSetKey,
  file: string,
  edited: Json,
  value: Json,
): string | null {
  const byValue = valueRefusal(entry.key, value);
  if (byValue !== null) return byValue;
  if (entry.target !== "repo") {
    const checked = validateConfig(file, edited);
    return checked.ok ? null : oneLine(describeConfigError(checked.error));
  }
  const checked = RepoConfig.safeParse(edited);
  if (checked.success) return null;
  return oneLine(
    checked.error.issues
      .map((i) => `${file}: ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n"),
  );
}

/** The file a key lives in: the repo's own config for a repo key, else the machine config. */
function fileOf(
  entry: ConfigSetKey,
  project: string | undefined,
  config: Config,
  machineFile: string,
  cwd: string,
): string {
  const repo = project === undefined ? undefined : config.projects?.[project]?.repo;
  return entry.target === "repo" && repo !== undefined
    ? join(resolve(cwd, repo), ".devd", "config.json")
    : machineFile;
}

/** The checks for the `machines.<name>` keys: the name is listed, and `hq` engineers is never true while a remote machine is listed. */
function machineRefusal(
  name: string | undefined,
  key: string,
  valueText: string,
  config: Config,
  now: number,
): string | null {
  if (name === undefined) return null;
  const names = Object.keys(config.machines ?? {});
  if (!names.includes(name))
    return `no machine named ${name}; allowed: ${names.length > 0 ? names.join(", ") : "none listed"}`;
  if (key.endsWith(".keep_until")) return keepUntilRefusal(key, valueText, now);
  return name === HQ_MACHINE &&
    key.endsWith(".engineers") &&
    parseValue(valueText) === true &&
    names.length > 1
    ? `${key} cannot be true on ${HQ_MACHINE}; Engineers stay off it`
    : null;
}

/** `keep_until` is an ISO-8601 UTC time, at most 4 hours after now; a past time ends a hold. */
function keepUntilRefusal(key: string, valueText: string, now: number): string | null {
  const at = parseHoldTime(parseValue(valueText));
  if (at === null) return `${key} must be an ISO-8601 UTC time, such as 2026-12-23T18:00:00Z`;
  return at - now > MAX_HOLD_MS
    ? `${key} may be at most 4 hours after now; set a new time when the hold needs more`
    : null;
}

function connectionRefusal(name: string | undefined, config: Config): string | null {
  if (name === undefined) return null;
  const names = Object.keys(config.connections ?? {});
  return names.includes(name)
    ? null
    : `no connection named ${name}; allowed: ${names.length > 0 ? names.join(", ") : "none listed"}`;
}

function projectNameRefusal(name: string | undefined, config: Config): string | null {
  if (name === undefined) return null;
  const names = Object.keys(config.projects ?? {});
  return names.includes(name)
    ? null
    : `no project named ${name}; allowed: ${names.length > 0 ? names.join(", ") : "none listed"}`;
}

/** `retro.fix_project` names a configured project; the check reads the value, not the key. */
function fixProjectRefusal(key: string, valueText: string, config: Config): string | null {
  if (key !== "retro.fix_project") return null;
  const value = parseValue(valueText);
  return projectNameRefusal(typeof value === "string" ? value : valueText, config);
}

/** `release.sync_machines` is a JSON array of `hq` and machines of the config; `hq` must be in it. */
function syncMachinesRefusal(key: string, valueText: string, config: Config): string | null {
  if (key !== "release.sync_machines") return null;
  const list = z.array(z.string()).safeParse(parseValue(valueText));
  if (!list.success) return `${key} must be a JSON array of machine names`;
  const allowed = [HQ_MACHINE, ...Object.keys(config.machines ?? {})];
  const unknown = list.data.find((n) => !allowed.includes(n));
  if (unknown !== undefined) return `no machine named ${unknown}; allowed: ${allowed.join(", ")}`;
  return list.data.includes(HQ_MACHINE) ? null : `${key} must include ${HQ_MACHINE}`;
}

/** `chief_of_staff.alone` true needs the operator split on: with it off no chief of staff runs. */
function aloneRefusal(key: string, valueText: string, config: Config): string | null {
  if (key !== "chief_of_staff.alone") return null;
  return parseValue(valueText) === true && config.operator?.enabled !== true
    ? `${key} true needs operator.enabled true: no chief of staff runs while it is off`
    : null;
}

/** `design_doc` names a connection of the config; the schema checks the rest of the value. */
function designDocRefusal(key: string, valueText: string, config: Config): string | null {
  if (key !== "design_doc") return null;
  const named = z.object({ connection: z.string() }).safeParse(parseValue(valueText));
  return named.success ? connectionRefusal(named.data.connection, config) : null;
}

function scopedEntry(entry: ConfigSetKey, project: string | undefined): ConfigSetKey {
  return (entry.key === "tick.auto_spawn" || entry.key === "spec.rounds") && project !== undefined
    ? { ...entry, target: "project" }
    : entry;
}

/** Validate a replacement before loading a broken spec.rounds value. */
function loadForSet(file: string, key: string, value: string, project: string | undefined) {
  const machine = loadConfig(file);
  if (machine.ok || key !== "spec.rounds") return machine;
  const raw = readRaw(file);
  if (typeof raw === "string") return machine;
  const path = project === undefined ? ["spec", "rounds"] : ["projects", project, "spec", "rounds"];
  const edited = withValue(raw, path, newValueOf(key, value));
  return edited === null ? machine : validateConfig(file, edited);
}

function configProject(
  entry: ConfigSetKey,
  project: string | undefined,
  config: Config,
  home: string,
  deps: CliDeps,
): { project?: string; error?: string } {
  return project === undefined && (entry.target === "repo" || entry.target === "project")
    ? sessionProject(config, home, deps)
    : { ...(project === undefined ? {} : { project }) };
}

/**
 * The config a `repo` or `repos` change would give, read from the file as it is: a TL may repair a
 * file that is invalid now. Null for any other key, or when the file cannot be read as JSON.
 */
function repairedConfig(
  file: string,
  key: string,
  valueText: string,
): { readonly config: Config } | { readonly refused: string } | null {
  const name = repoSettingProject(key);
  if (name === undefined) return null;
  const raw = readRaw(file);
  if (typeof raw === "string") return { refused: raw };
  const edited = withValue(
    raw,
    ["projects", name, PROJECT_REPO.test(key) ? "repo" : "repos"],
    parseValue(valueText),
  );
  if (edited === null) return { refused: `${key}: a step of the key path is not an object` };
  const checked = validateConfig(file, edited);
  return checked.ok
    ? { config: checked.value }
    : { refused: oneLine(describeConfigError(checked.error)) };
}

/** The config as it is, or, for a `repo` or `repos` key, as the change would repair it. */
function configToChange(
  file: string,
  key: string,
  valueText: string,
  project: string | undefined,
): { readonly config: Config } | Early {
  const machine = loadForSet(file, key, valueText, project);
  if (machine.ok) return { config: machine.value };
  const repaired = repairedConfig(file, key, valueText);
  if (repaired === null) return { refused: describeConfigError(machine.error) };
  return repaired;
}

/** True when the key already holds the new value and a repeat records nothing. */
function sameValue(key: string, oldValue: unknown, newValue: unknown): boolean {
  if (key === RESUME_KEY || key === "lead_policy" || oldValue === undefined) return false;
  return JSON.stringify(oldValue) === JSON.stringify(newValue);
}

/** The name of the allowed-key entry that a concrete key matches. */
function entryKeyOf(key: string): string {
  if (CONNECTION_APP.exec(key) !== null) return CONNECTION_APP_KEY;
  if (PROJECT_REPO.test(key)) return PROJECT_REPO_KEY;
  if (PROJECT_REPOS.test(key)) return PROJECT_REPOS_KEY;
  const machineMatch = MACHINE_KEY.exec(key);
  return machineMatch === null ? key : `machines.<name>.${machineMatch[2]}`;
}

/** The refusal of a key that is not allowed; the retired `keep_running` names its successor. */
function unknownKeyRefusal(key: string, keys: readonly ConfigSetKey[]): string {
  const retired = OLD_KEEP_KEY.exec(key);
  if (retired !== null)
    return `${key} no longer holds a machine; set machines.${retired[1]}.keep_until to an ISO-8601 UTC time at most 4 hours ahead`;
  return `${key} is not a key devd config set may change; allowed: ${keys.map((k) => k.key).join(", ")}`;
}

/** Runs the checks in their order. A plan means the file may be written. */
function planOf(
  keys: readonly ConfigSetKey[],
  key: string,
  valueText: string,
  project: string | undefined,
  deps: CliDeps,
): Plan | Early {
  const refused = (why: string): Early => ({ refused: why });
  const byRole = roleRefusal(deps.env.DEVD_ROLE, key);
  if (byRole !== null) return refused(byRole);

  const home = devdHome(deps.env);
  const machineFile = join(home, "config.json");
  const loaded = configToChange(machineFile, key, valueText, project);
  if (!("config" in loaded)) return loaded;
  const { config } = loaded;
  if (config.hq !== undefined)
    return refused("devd config set runs on HQ only; this machine is a worker");

  const machineMatch = MACHINE_KEY.exec(key);
  const machineName = machineMatch?.[1];
  const connectionName = CONNECTION_APP.exec(key)?.[1];
  const projectName = PROJECT_REPOS.exec(key)?.[1] ?? PROJECT_REPO.exec(key)?.[1];
  const wanted = entryKeyOf(key);
  const found = keys.find((k) => k.key === wanted);
  if (found === undefined) return refused(unknownKeyRefusal(key, keys));
  const selected = configProject(found, project, config, home, deps);
  if (selected.error !== undefined) return refused(selected.error);
  project = selected.project;
  const entry = scopedEntry(found, project);
  const invalid =
    emOnlyRefusal(
      entry,
      deps.env.DEVD_ROLE,
      config.operator?.enabled === true,
      chiefAlone(config),
    ) ??
    targetRefusal(entry, project, config) ??
    machineRefusal(machineName, key, valueText, config, deps.clock.now()) ??
    connectionRefusal(connectionName, config) ??
    projectNameRefusal(projectName, config) ??
    fixProjectRefusal(key, valueText, config) ??
    designDocRefusal(key, valueText, config) ??
    syncMachinesRefusal(key, valueText, config) ??
    aloneRefusal(key, valueText, config);
  if (invalid !== null) return refused(invalid);

  const file = fileOf(entry, project, config, machineFile, deps.cwd);
  const path: Path =
    entry.target === "project" ? ["projects", project ?? "", ...key.split(".")] : key.split(".");
  const shown = entry.target === "repo" ? `${key} (repo of ${project})` : path.join(".");

  const raw = readRaw(file);
  if (typeof raw === "string") return refused(raw);
  const oldValue = readAt(raw, path);
  const newValue = newValueOf(key, valueText);
  if (sameValue(key, oldValue, newValue)) return { unchanged: shown };
  const edited = withValue(raw, path, newValue);
  if (edited === null) return refused(`${path.join(".")}: a step of the key path is not an object`);
  const bySchema = schemaRefusal(entry, file, edited, newValue);
  if (bySchema !== null) return refused(bySchema);
  return { key, file, shown, oldValue, newValue, edited, config, home, project };
}

function fileMode(file: string): number | null {
  try {
    return statSync(file).mode & 0o777;
  } catch {
    return null;
  }
}

/** Backs up, writes a temp file and renames it over `plan.file`. A string is the failure. */
export function writeFile(
  plan: Pick<Plan, "file" | "edited">,
  deps: CliDeps,
  files: ConfigFiles,
): string | null {
  const { file } = plan;
  const mode = fileMode(file);
  const temp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${deps.clock.now()}`);
  let what = "backup";
  try {
    if (mode !== null) backUp(file, deps.clock.now(), files);
    what = "temp write";
    files.writeTemp(temp, `${JSON.stringify(plan.edited, null, 2)}\n`, mode ?? 0o600);
    what = "rename";
    files.rename(temp, file);
    return null;
  } catch (e) {
    try {
      files.remove(temp);
    } catch {
      // The temp file may not exist.
    }
    return `${what}: ${errorText(e)}`;
  }
}

/** Logs and tells after the rename. A failure is a warning; returns how many there were. */
function announce(plan: Plan, from: string, store: Store, deps: CliDeps): number {
  const change = `${show(plan.oldValue)} -> ${show(plan.newValue)}`;
  const steps: [string, () => void][] = [
    [
      "log",
      () =>
        new JsonlFileLogger(plan.config.log_path ?? join(plan.home, "devd.log"), deps.clock).log({
          kind: "message",
          level: "info",
          text: `config set ${plan.shown}: ${change} by ${from}`,
        }),
    ],
    [
      "tell",
      () => {
        const text = `devd config: ${plan.shown} changed from ${show(plan.oldValue)} to ${show(plan.newValue)}`;
        const row = store.getSession(from);
        // A TL's own `repo` and `repos` write is a record: it wakes no one and reaches no one.
        if (row?.role === "tl" && repoSettingProject(plan.key) !== undefined)
          return recordChange(store, from, text);
        if (row?.role === "operator") return recordChange(store, from, text);
        store.addDevdMessage({ kind: "config-changed", type: "message", from, to: "owner", text });
      },
    ],
  ];
  let failed = 0;
  for (const [what, body] of steps) {
    try {
      body();
    } catch (e) {
      failed++;
      deps.err(`devd config set: warning: ${what}: ${errorText(e)}\n`);
    }
  }
  return failed;
}

/** The notice of an operator's or a TL's own repo change: stored as a record, read by nobody's wake. */
function recordChange(store: Store, from: string, text: string): void {
  store.addDevdMessage({
    kind: "config-recorded",
    type: "message",
    from,
    to: from,
    text,
    acked: true,
  });
}

/** A TL writes the `repo` and `repos` of its own project only; the EM and the owner write any. */
function repoSettingRefusal(store: Store, caller: string, key: string): string | null {
  const name = repoSettingProject(key);
  if (name === undefined) return null;
  const row = store.getSession(caller);
  // The stored role of the authenticated session decides, whatever DEVD_ROLE says.
  if (row !== null && row.role !== "tl" && !isEmRole(row.role))
    return `a ${row.role} session may not change the repo settings of a project`;
  if (row?.role === "tl" && row.project !== name)
    return `a TL session writes only its own project (${row.project ?? "none"}), not ${name}`;
  return null;
}

function leadPolicyWriteRefusal(
  store: Store,
  caller: string,
  key: string,
  project?: string,
): string | null {
  if (key !== "lead_policy") return null;
  const row = store.getSession(caller);
  if (isEmRole(row?.role) || (row?.role === "tl" && row.project === project)) return null;
  return "only the assigned tech lead or engineering manager may change this lead policy";
}

const OWNS_EM_ONLY = "owns limits what devd may change in the tracker; only the EM may change it";

/** The role the environment names, for the owns key: only the stored role decides, so this refuses a name that is no EM. */
function ownsEnvRefusal(role: string | undefined): string | null {
  return role === undefined || isEmRole(role) ? null : OWNS_EM_ONLY;
}

/**
 * The rule for the owns key. The stored role of the authenticated session decides, whatever
 * DEVD_ROLE says: only an EM session, and a chief of staff only while the operator is off. A
 * terminal with no session is a person and may change it.
 */
export function ownsWriteRefusal(
  store: Store,
  caller: { readonly from: string; readonly kind: string },
  operatorOn: boolean,
  alone: boolean,
): string | null {
  if (caller.kind === "owner") return null;
  const role = caller.kind === "session" ? store.getSession(caller.from)?.role : undefined;
  return isEmRole(role) && !chiefWithoutPowers(role, operatorOn, alone) ? null : OWNS_EM_ONLY;
}

/** Prints the refusal of a config change and returns its exit code. */
function refuseSet(deps: CliDeps, why: string): number {
  deps.err(`refused config-set: ${why}\n`);
  return EXIT_USAGE;
}

/** True for a key that a change must push to the workers: a synced project key or the sign-in entry. */
const pushedKey = (key: string): boolean =>
  SYNCED_PROJECT_KEYS.includes(key) || key === "staging_signin";

/** The logic of `devd config set`, over `keys` and the file steps `files`. */
function configSetLocked(
  keys: readonly ConfigSetKey[],
  args: readonly string[],
  deps: CliDeps,
  files: ConfigFiles = REAL_CONFIG_FILES,
  written: { projectKeys: boolean } = { projectKeys: false },
): number {
  const parsed = parseCommand(args, { project: { type: "string" } }, Flags, Positionals);
  if (!parsed.ok) {
    deps.err(`devd config: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const refuse = (why: string): number => refuseSet(deps, why);
  const [, key, valueText] = parsed.value.positionals;
  const plan = planOf(keys, key, valueText, parsed.value.flags.project, deps);
  if ("refused" in plan) return refuse(plan.refused);
  if ("unchanged" in plan) {
    // An unchanged HQ value still goes to the workers: it is how a drifted worker is repaired.
    written.projectKeys = pushedKey(key);
    deps.out(`unchanged ${plan.unchanged}\n`);
    return EXIT_OK;
  }

  const home = plan.home;
  const store = Store.openIn(home, plan.config, deps.clock);
  if (!store.ok) {
    deps.err(`devd config set: ${describeStoreError(store.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    const caller = callerOf(deps.env, store.value);
    if (!caller.ok) return refuse(caller.error);
    const policyRefused = leadPolicyWriteRefusal(store.value, caller.value.from, key, plan.project);
    if (policyRefused !== null) return refuse(policyRefused);
    const ownRefused = repoSettingRefusal(store.value, caller.value.from, key);
    if (ownRefused !== null) return refuse(ownRefused);
    const ownsRefused =
      key === OWNS_KEY
        ? ownsWriteRefusal(
            store.value,
            caller.value,
            plan.config.operator?.enabled === true,
            chiefAlone(plan.config),
          )
        : null;
    if (ownsRefused !== null) return refuse(ownsRefused);
    if (key === "lead_policy" && JSON.stringify(plan.oldValue) === JSON.stringify(plan.newValue)) {
      deps.out(`unchanged ${plan.shown}\n`);
      return EXIT_OK;
    }
    const failure = writeFile(plan, deps, files);
    if (failure !== null) {
      deps.err(`devd config set: ${failure}\n`);
      return EXIT_FAIL;
    }
    written.projectKeys = pushedKey(key);
    if (plan.shown === RESUME_KEY)
      store.value.appendEvent("tick.resumed", { by: caller.value.from });
    const failed = announce(plan, caller.value.from, store.value, deps);
    deps.out(`set ${plan.shown}: ${show(plan.oldValue)} -> ${show(plan.newValue)}\n`);
    return failed === 0 ? EXIT_OK : EXIT_FAIL;
  } finally {
    store.value.close();
  }
}

/** Runs `change` with the admission policy lock held: what it reads is what it replaces. */
async function underPolicyLock(deps: CliDeps, change: () => Promise<number>): Promise<number> {
  const lock = await policyLock(join(devdHome(deps.env), "locks"), deps.clock);
  if (!lock.ok) {
    deps.err(`devd config set: ${describeLockError(lock.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    return await change();
  } finally {
    lock.value.release();
  }
}

/** The change and the push of a config set; the caller holds the policy lock. */
async function setAndPush(
  keys: readonly ConfigSetKey[],
  args: readonly string[],
  deps: CliDeps,
  files: ConfigFiles,
): Promise<number> {
  const written = { projectKeys: false };
  const code = configSetLocked(keys, args, deps, files, written);
  // The push stays under the policy lock: a later change cannot be overwritten by the older
  // HQ values of a push that is still on its way to a worker.
  if (!written.projectKeys) return code;
  return (await pushProjectKeys(deps)) && code === EXIT_OK ? EXIT_OK : EXIT_FAIL;
}

/** Config reads and the atomic replacement share the admission policy lock. */
export function configSetWith(
  keys: readonly ConfigSetKey[],
  args: readonly string[],
  deps: CliDeps,
  files: ConfigFiles = REAL_CONFIG_FILES,
): Promise<number> {
  return underPolicyLock(deps, () => setAndPush(keys, args, deps, files));
}

/**
 * Copies HQ's `teams` and `card_team` to every worker, now that HQ's file changed. Each worker
 * that is down or still differs is named on stderr; the others are synced anyway. True when
 * no worker differs.
 */
async function pushProjectKeys(deps: CliDeps): Promise<boolean> {
  const home = devdHome(deps.env);
  const file = join(home, "config.json");
  const config = loadConfig(file);
  const raw = readRaw(file);
  if (!config.ok || typeof raw === "string") return true;
  const workers = Object.keys(config.value.machines ?? {}).filter((m) => m !== HQ_MACHINE);
  if (workers.length === 0) return true;
  const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
  const transport = cliTransport({ logger, home, deps });
  let clean = true;
  for (const alias of workers) {
    const res = await syncProjectKeys(transport, alias, raw);
    for (const line of res.mismatches) deps.err(`devd config set: warning: ${line}\n`);
    if (res.mismatches.length > 0 && !res.down) clean = false;
  }
  return clean;
}

export async function configCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  if (args[0] === "check") {
    const config = loadConfig(join(devdHome(deps.env), "config.json"));
    if (!config.ok) {
      deps.err(`devd config check: ${describeConfigError(config.error)}\n`);
      return EXIT_FAIL;
    }
    deps.out("devd config check: ok\n");
    for (const name of ownsUnsetProjects(config.value)) deps.out(`warn ${ownsUnsetLine(name)}\n`);
    return EXIT_OK;
  }
  if (args[0] === "owns") return ownsCommand(args.slice(1), deps);
  if (args[0] !== "set") {
    deps.err(`devd config: unknown subcommand\n${USAGE}`);
    return EXIT_USAGE;
  }
  const given = parseCommand(args, { project: { type: "string" } }, Flags, Positionals);
  if (given.ok && given.value.positionals[1] === OWNS_KEY) return ownsReplace(args, deps);
  return configSetWith(CONFIG_SET_KEYS, args, deps);
}

const OwnsKeyName = z.enum(OWNS_KEYS);
const OwnsFlags = z.strictObject({ project: z.string().min(1).optional() });

const ownsUsage = (deps: CliDeps, why: string): number => {
  deps.err(`devd config owns: ${why}\n${USAGE}`);
  return EXIT_USAGE;
};

const ownsFail = (deps: CliDeps, why: string): number => {
  deps.err(`devd config owns: ${why}\n`);
  return EXIT_FAIL;
};

/** The lines of `owns show`: one for each value of each key. */
function ownsLines(owns: Owns): string[] {
  return OWNS_KEYS.flatMap((key) => ownsValues(owns, key).map((v) => `${key} ${v}`));
}

/** The values of one key after a value is added or removed. */
function valuesAfter(values: readonly string[], sub: "add" | "remove", value: string): string[] {
  if (sub === "remove") return values.filter((v) => v !== value);
  return values.includes(value) ? [...values] : [...values, value];
}

/** The owns after one value is added or removed; null when no key would be left. */
function changedOwns(owns: Owns | undefined, sub: "add" | "remove", key: OwnsKey, value: string) {
  const next: Record<string, string | string[]> = {};
  for (const k of OWNS_KEYS) {
    const values = owns === undefined ? [] : ownsValues(owns, k);
    const kept = k === key ? valuesAfter(values, sub, value) : [...values];
    const [only] = kept;
    if (only !== undefined) next[k] = kept.length === 1 ? only : kept;
  }
  return Object.keys(next).length === 0 ? null : next;
}

const named = (list: readonly string[]): string => list.join(", ") || "none";

/** The refusal when the tracker has no team with this key, else null. */
async function teamRefusal(open: OpenConnection, value: string): Promise<string | null> {
  if ((await open.tracker.states(value)).ok) return null;
  const { connection } = open;
  const have = connection.kind === "linear" ? (connection.teams ?? [connection.team]) : [];
  return `the tracker has no team with key ${value}; the project reads: ${named(have)}`;
}

/** The refusal when the tracker has no milestone of this name or id, else null. */
async function milestoneRefusal(
  open: OpenConnection,
  projects: readonly TrackerProject[],
  value: string,
): Promise<string | null> {
  const names: string[] = [];
  for (const p of projects) {
    const milestones = await open.tracker.milestones(p.id);
    if (!milestones.ok) return `cannot read the milestones of ${p.name}`;
    if (milestones.value.some((m) => m.name === value || m.id === value)) return null;
    names.push(...milestones.value.map((m) => m.name));
  }
  return `the tracker has no milestone "${value}"; it has: ${named([...new Set(names)])}`;
}

/**
 * The refusal when the tracker has no such project, milestone or team, else null. The refusal
 * lists the names the tracker has. A label has no list to ask.
 */
async function trackerRefusal(
  open: OpenConnection,
  config: Config,
  project: string,
  proposed: Owns,
  key: OwnsKey,
  value: string,
): Promise<string | null> {
  if (key === "label") return null;
  if (key === "teams") return teamRefusal(open, value);
  const all = await open.tracker.projects();
  if (!all.ok) return `cannot read the tracker projects: ${describeTrackerError(all.error)}`;
  if (key === "projects") {
    const found = all.value.some((p) => p.name === value || p.id === value);
    return found
      ? null
      : `the tracker has no project "${value}"; it has: ${named(all.value.map((p) => p.name))}`;
  }
  const own = config.projects?.[project];
  const wanted = new Set([...(trackerProjectSet(own) ?? []), ...ownsValues(proposed, "projects")]);
  const among = all.value.filter(
    (p) => wanted.size === 0 || wanted.has(p.name) || wanted.has(p.id),
  );
  return milestoneRefusal(open, among, value);
}

function ownsConnection(config: Config, project: string, deps: CliDeps) {
  return openTlConnection(config, project, deps.env, devdHome(deps.env), deps.tracker);
}

/** `devd config owns show|add|remove|check`. */
async function ownsCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    { project: { type: "string" } },
    OwnsFlags,
    z.array(z.string()),
  );
  if (!parsed.ok) return ownsUsage(deps, parsed.error);
  const [sub, ...rest] = parsed.value.positionals;
  const project = parsed.value.flags.project;
  if (sub !== "show" && sub !== "add" && sub !== "remove" && sub !== "check")
    return ownsUsage(deps, "the subcommand is show, add, remove or check");
  if (project === undefined) return ownsUsage(deps, `${sub} needs --project <name>`);
  const home = devdHome(deps.env);
  const loaded = loadConfig(join(home, "config.json"));
  if (!loaded.ok) return ownsFail(deps, describeConfigError(loaded.error));
  const config = loaded.value;
  const entry = config.projects?.[project];
  if (entry === undefined)
    return ownsFail(deps, projectNameRefusal(project, config) ?? "no such project");
  if (sub === "show") {
    if (entry.owns === undefined) {
      deps.out(`${ownsUnsetLine(project)}\n`);
      return EXIT_OK;
    }
    deps.out(`${ownsLines(entry.owns).join("\n")}\n`);
    return EXIT_OK;
  }
  if (sub === "check") return ownsCheck(config, project, rest, deps);
  return ownsChange(project, sub, rest, deps);
}

/** The refusal of the first entry that the tracker does not have, else null. */
async function entriesRefusal(
  config: Config,
  project: string,
  proposed: Owns,
  entries: readonly { key: OwnsKey; value: string }[],
  deps: CliDeps,
): Promise<string | null> {
  if (entries.length === 0) return null;
  const opened = ownsConnection(config, project, deps);
  if (!opened.ok) return describeCardError(opened.error);
  for (const { key, value } of entries) {
    const missing = await trackerRefusal(opened.value, config, project, proposed, key, value);
    if (missing !== null) return missing;
  }
  return null;
}

/** The config as it is now; the caller holds the policy lock, so it is the one that is replaced. */
function freshConfig(deps: CliDeps): Result<Config, string> {
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  return loaded.ok ? ok(loaded.value) : err(describeConfigError(loaded.error));
}

/** `owns add` and `owns remove`: one value of one key, through the same plan as `config set`. */
async function ownsChange(
  project: string,
  sub: "add" | "remove",
  rest: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const [given, value] = rest;
  const key = OwnsKeyName.safeParse(given);
  if (rest.length !== 2 || !key.success || value === undefined)
    return ownsUsage(deps, `${sub} needs <teams|projects|milestones|label> <value>`);
  // The role named in the environment comes before the tracker. The stored role of the session
  // is checked when the file is written: the tracker is only read before that.
  const refused = ownsEnvRefusal(deps.env.DEVD_ROLE);
  if (refused !== null) return refuseSet(deps, refused);
  return underPolicyLock(deps, async () => {
    const config = freshConfig(deps);
    if (!config.ok) return ownsFail(deps, config.error);
    const next = changedOwns(config.value.projects?.[project]?.owns, sub, key.data, value);
    if (next === null)
      return ownsFail(
        deps,
        "this would leave owns empty, and a project with no owns changes nothing in the tracker; add the next entry first",
      );
    const missing = await entriesRefusal(
      config.value,
      project,
      next,
      sub === "add" ? [{ key: key.data, value }] : [],
      deps,
    );
    if (missing !== null) return refuseSet(deps, missing);
    return setAndPush(
      CONFIG_SET_KEYS,
      ["set", "--project", project, OWNS_KEY, JSON.stringify(next)],
      deps,
      REAL_CONFIG_FILES,
    );
  });
}

/**
 * `config set --project <name> owns <json>`: the same check of the tracker as `owns add`, for
 * each entry of the new setting, before the file is written. A text that is no `owns` goes on to
 * the plan of `config set`, which refuses it.
 */
async function ownsReplace(args: readonly string[], deps: CliDeps): Promise<number> {
  const refused = ownsEnvRefusal(deps.env.DEVD_ROLE);
  if (refused !== null) return refuseSet(deps, refused);
  const parsed = parseCommand(args, { project: { type: "string" } }, Flags, Positionals);
  const text = parsed.ok ? parsed.value.positionals[2] : undefined;
  return underPolicyLock(deps, async () => {
    const config = freshConfig(deps);
    const owns = Owns.safeParse(text === undefined ? undefined : parseValue(text));
    // The project is the one the plan of `config set` resolves, the session's when none is given;
    // the file is written for that same project.
    const target =
      config.ok && parsed.ok
        ? (parsed.value.flags.project ??
          sessionProject(config.value, devdHome(deps.env), deps).project)
        : undefined;
    if (config.ok && target !== undefined && owns.success) {
      const entries = OWNS_KEYS.flatMap((key) =>
        ownsValues(owns.data, key).map((value) => ({ key, value })),
      );
      const missing = await entriesRefusal(config.value, target, owns.data, entries, deps);
      if (missing !== null) return refuseSet(deps, missing);
    }
    const written =
      target === undefined ? args : ["set", "--project", target, OWNS_KEY, text ?? ""];
    return setAndPush(CONFIG_SET_KEYS, written, deps, REAL_CONFIG_FILES);
  });
}

/** `owns check`: reads each item from the tracker and prints `in` with the entry, or `out`. It writes nothing. */
async function ownsCheck(
  config: Config,
  project: string,
  ids: readonly string[],
  deps: CliDeps,
): Promise<number> {
  if (ids.length === 0) return ownsUsage(deps, "check needs one or more item ids");
  const opened = ownsConnection(config, project, deps);
  if (!opened.ok) return ownsFail(deps, describeCardError(opened.error));
  const { tracker, owns } = opened.value;
  let failed = false;
  for (const given of ids) {
    const id = trackerIdSafe(given);
    if (!id.success) {
      deps.err(`${given}: not an item id\n`);
      failed = true;
      continue;
    }
    const read = await tracker.card(id.data);
    if (!read.ok) {
      deps.err(`${given}: cannot read the item: ${read.error.kind}\n`);
      failed = true;
      continue;
    }
    const hit = scopeMatch(owns, itemOf(read.value));
    deps.out(hit === null ? `${given} out\n` : `${given} in ${hit.key} ${hit.value}\n`);
  }
  return failed ? EXIT_FAIL : EXIT_OK;
}
