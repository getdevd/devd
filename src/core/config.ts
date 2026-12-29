import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { z } from "zod";
import { askKindSpec } from "./ask-kinds.ts";
import {
  namespaceOf,
  namespacesReading,
  projectNamespace,
  projectTeams,
  teamsOf,
} from "./card-namespaces.ts";
import { type CardSize, CardType, cardSizeOf, cardTypeOf } from "./card-sections.ts";
import { CardId, isNamespace, MAX_NAMESPACE_LENGTH, UNRESOLVED_NAMESPACE } from "./ids.ts";
import { Owns, ownsValues } from "./scope.ts";

export type { Owns } from "./scope.ts";

export { namespaceOf, namespacesReading, projectNamespace, projectTeams, teamsOf };

import { assertNever, err, ok, type Result } from "./result.ts";
import { standaloneInstall } from "./stand-in.ts";
import type { CardClass, OwnerPromptPolicy } from "./store.ts";
import { BUILT_IN_TRIAGE_PROVIDER, triageProviderKnown } from "./triage-registry.ts";

/**
 * The team's names for the four states devd moves cards through, and optionally its
 * backlog. `backlog` is read-only for devd (`devd card list --backlog`); it is `Backlog`
 * when the key is absent. `todo` is the state `devd card move <id> todo` sets; it is `Todo`
 * when the key is absent. `canceled` names the state of a closed, not shipped card; it is
 * `Canceled` when the key is absent.
 */
const TeamStates = z.strictObject({
  backlog: z.string().min(1).optional(),
  todo: z.string().min(1).optional(),
  ready: z.string().min(1),
  in_progress: z.string().min(1),
  in_review: z.string().min(1),
  done: z.string().min(1),
  canceled: z.string().min(1).optional(),
});

/**
 * One workspace and team devd may call. A workspace without an API key (one where the
 * owner is a guest) is not a connection: other sessions reach it through their own MCP.
 */
const LinearConnection = z.strictObject({
  kind: z.literal("linear"),
  workspace: z
    .string()
    .min(1)
    .superRefine((value, ctx) => {
      if (!isNamespace(value))
        ctx.addIssue({
          code: "custom",
          message: `a workspace is lower case letters, digits and "-", starts with a letter or digit, at most ${MAX_NAMESPACE_LENGTH} characters`,
        });
      else if (value.startsWith("file-") || value === UNRESOLVED_NAMESPACE)
        ctx.addIssue({
          code: "custom",
          message: `a workspace may not start with "file-" or be "${UNRESOLVED_NAMESPACE}"`,
        });
    }),
  team: z.string().min(1),
  /** Name of the environment variable that holds the API key. The key itself is never stored. */
  api_key_env: z
    .string({
      error: "a connection needs the name of the environment variable that holds its API key",
    })
    .regex(/^[A-Z_][A-Z0-9_]*$/),
  /**
   * An optional OAuth app: the names of the variables that hold its client id and secret.
   * With both values found, devd calls Linear as the app user; else it uses the API key.
   */
  app: z
    .strictObject({
      client_id_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
      client_secret_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
    })
    .optional(),
  states: TeamStates,
});

/**
 * A connection to one JSON file that holds the states, projects, milestones and cards. It
 * needs no key and sends no request. Only a config that says `file` uses it.
 */
const FileConnection = z.strictObject({
  kind: z.literal("file"),
  file: z
    .string()
    .min(1)
    .refine((path) => isAbsolute(path), "expected an absolute path")
    .superRefine((path, ctx) => {
      if (!existsSync(path)) ctx.addIssue({ code: "custom", message: `no such file: ${path}` });
    }),
  states: TeamStates,
});

export const CONNECTION_KINDS: readonly string[] = ["linear", "file"];

const Connection = z.discriminatedUnion("kind", [LinearConnection, FileConnection], {
  error: () => `a connection's kind is one of: ${CONNECTION_KINDS.join(", ")}`,
});
function refineFileName(name: string, c: Connection, ctx: z.RefinementCtx): void {
  if (c.kind !== "file" || (isNamespace(name) && isNamespace(`file-${name}`))) return;
  ctx.addIssue({
    code: "custom",
    path: ["connections", name],
    message: `a file connection name is lower case letters, digits and "-", starts with a letter or digit, at most ${MAX_NAMESPACE_LENGTH - 5} characters`,
  });
}

/**
 * An app variable never names any connection's API key variable, and the two names differ,
 * so a secret is never read or copied as a key.
 */
function refineConnectionApps(
  config: { connections?: Record<string, Connection> | undefined },
  ctx: z.RefinementCtx,
): void {
  const connections = Object.entries(config.connections ?? {});
  const keys = new Set<string>();
  for (const [, c] of connections) if (c.kind === "linear") keys.add(c.api_key_env);
  for (const [name, c] of connections) {
    refineFileName(name, c, ctx);
    if (c.kind !== "linear" || c.app === undefined) continue;
    const { client_id_env: id, client_secret_env: secret } = c.app;
    const problem = (field: string, message: string) =>
      ctx.addIssue({ code: "custom", path: ["connections", name, "app", field], message });
    const clash = `is an api_key_env of a connection; an app variable must differ`;
    if (keys.has(id)) problem("client_id_env", `${id} ${clash}`);
    if (keys.has(secret)) problem("client_secret_env", `${secret} ${clash}`);
    if (id === secret)
      problem("client_secret_env", "client_id_env and client_secret_env must differ");
  }
}

/** The name of the environment variable that holds the connection's API key; null for a file. */
export function apiKeyEnvOf(connection: Connection | undefined): string | null {
  return connection?.kind === "linear" ? connection.api_key_env : null;
}
/** The team key of a Linear connection; undefined for a file. */
export function teamOf(connection: Connection | undefined): string | undefined {
  return connection?.kind === "linear" ? connection.team : undefined;
}
/**
 * `teams` is not a connection key: the project's team list is merged in when the project
 * opens its connection (see `selectConnection`).
 */
export type LinearConnection = z.infer<typeof LinearConnection> & {
  readonly teams?: readonly string[];
  /** The project's scope, merged in with its team list; the tracker layer checks every write with it. */
  readonly owns?: Owns;
};
export type FileConnection = z.infer<typeof FileConnection> & {
  /** The project's scope, merged in as for a Linear connection. */
  readonly owns?: Owns;
};
export type Connection = LinearConnection | FileConnection;

/** Who `devd tick` can tell about a flag. */
export const EscalationLevel = z.enum(["tl", "em", "owner"]);
export type EscalationLevel = z.infer<typeof EscalationLevel>;

const SpecSettings = z.strictObject({ rounds: z.number().int().min(1).max(10).optional() });

function evidenceOrigin(value: string): string | null {
  const https = /^https:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\])(?::[0-9]+)?\/?$/;
  const loopback = /^http:\/\/127\.0\.0\.1:[0-9]+\/?$/;
  if (!https.test(value) && !loopback.test(value)) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export const EvidenceAccessIdentity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,95}$/);
const SpecEvidenceTarget = z.strictObject({
  origin: z.string().transform((value, ctx) => {
    const origin = evidenceOrigin(value);
    if (origin !== null) return origin;
    ctx.addIssue({
      code: "custom",
      message: "expected a bare HTTPS origin or an explicit 127.0.0.1 HTTP port, without a path",
    });
    return z.NEVER;
  }),
  credential_file: z
    .string()
    .refine(
      (value) => isAbsolute(value) || value.startsWith("~/"),
      "expected an absolute or ~/ path",
    ),
  access_identity: EvidenceAccessIdentity,
});
export type SpecEvidenceTarget = z.infer<typeof SpecEvidenceTarget>;

const ProjectSpecSettings = SpecSettings.extend({
  evidence: z
    .record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/), SpecEvidenceTarget)
    .refine((targets) => Object.keys(targets).length > 0, "at least one evidence environment")
    .optional(),
});

const VerificationCommands = z
  .array(
    z.strictObject({
      argv: z
        .array(z.string())
        .min(1)
        .refine((argv) => argv[0] !== "", "executable is required"),
      timeout_ms: z.number().int().positive().max(30000),
    }),
  )
  .max(5)
  .optional();

const VerifierStaging = z.strictObject({
  secret_file: z
    .string()
    .max(4096)
    .refine((path) => isAbsolute(path) && !/[\0\r\n]/.test(path), "an absolute file path")
    .optional(),
  proof_tools: z
    .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/))
    .min(1)
    .max(20),
});
export type VerifierStaging = z.infer<typeof VerifierStaging>;

/** The one DEVD_ name a project may set for its verifier. */
const VERIFIER_ENV_DEVD_NAME = "DEVD_STAGING_LOG_PROJECT";

/** Why `name` may not be a verifier environment variable, or null when it may. */
export function verifierEnvNameRefusal(name: string): string | null {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return "a name is upper-case letters, digits and underscore";
  if (name === "PATH" || name === "HOME") return `${name} is not allowed`;
  if (name.startsWith("GOOGLE_") || name.startsWith("GIT_"))
    return "GOOGLE_ and GIT_ are not allowed";
  if (name.startsWith("DEVD_") && name !== VERIFIER_ENV_DEVD_NAME)
    return `DEVD_ names are not allowed except ${VERIFIER_ENV_DEVD_NAME}`;
  return null;
}

/** Plain environment values a project's verifier session gets; never a secret. */
const VerifierEnv = z.record(z.string(), z.string()).superRefine((map, ctx) => {
  for (const [name, value] of Object.entries(map)) {
    const refused = verifierEnvNameRefusal(name);
    if (refused !== null)
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: `verifier_env entry ${name}: ${refused}`,
      });
    else if (/[\0\r\n]/.test(value))
      ctx.addIssue({
        code: "custom",
        path: [name],
        message: `verifier_env entry ${name}: a value is one line of plain text`,
      });
  }
});

/** The names a session runner or the shell needs: a secret may not overwrite them. */
const RESERVED_SECRET_NAMES: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TERM",
  "LANG",
  "TMPDIR",
];
const RESERVED_SECRET_PREFIXES: readonly string[] = ["DEVD_", "GOOGLE_", "GIT_"];
/** The form of a secret id the staging secrets use. */
const SECRET_ID_FORM = /^staging-[A-Z][A-Z0-9_]*$/;

/** Why an environment variable name may not hold a verifier secret, or null. Never shows a secret id. */
export function verifierSecretNameRefusal(name: string): string | null {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return "the name must match [A-Z][A-Z0-9_]*";
  if (
    RESERVED_SECRET_NAMES.includes(name) ||
    RESERVED_SECRET_PREFIXES.some((p) => name.startsWith(p))
  )
    return "the name is one that the session runner or the shell uses";
  return null;
}

/** The map of verifier_secrets: variable name to Secret Manager secret id. Errors name the entry only. */
const VerifierSecrets = z.record(z.string(), z.string()).superRefine((map, ctx) => {
  for (const [name, id] of Object.entries(map)) {
    const why = verifierSecretNameRefusal(name);
    if (why !== null) ctx.addIssue({ code: "custom", message: `entry ${name}: ${why}` });
    else if (!SECRET_ID_FORM.test(id))
      ctx.addIssue({
        code: "custom",
        message: `entry ${name}: the secret id must match staging-[A-Z][A-Z0-9_]*`,
      });
  }
});

const LeadPolicy = z.strictObject({
  engineer: z.string().min(1),
  verifier: z.string().min(1),
  reviewers: z.strictObject({
    default: z.array(z.string().min(1)).min(1),
    spec: z.array(z.string().min(1)).min(1).optional(),
    code: z.array(z.string().min(1)).min(1).optional(),
    pmv: z.array(z.string().min(1)).min(1).optional(),
  }),
});

const FocusEpicId = z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/, "an issue id like TEAM-123");

const Project = z.strictObject({
  /** Launch policy of the lead addressed as tl:<project>. Null disables it for new issues. */
  lead_policy: LeadPolicy.nullable().optional(),
  spec: ProjectSpecSettings.optional(),
  /** Verifier tool settings provisioned on this machine, never copied from HQ. */
  verifier_staging: VerifierStaging.optional(),
  /** Plain environment values set in this project's verifier sessions only. */
  verifier_env: VerifierEnv.optional(),
  /** Extra Secret Manager secrets for the verifier: variable name to secret id. Empty by default. */
  verifier_secrets: VerifierSecrets.optional(),
  repo: z.string().min(1),
  /** The fewest logical cores a machine needs to run this project's Engineer. Default 1. */
  min_engineer_cores: z.number().int().positive().optional(),
  tick: z
    .strictObject({
      auto_spawn: z.boolean().optional(),
      /** Overrides `tick.start_without_tl` for this project when set. */
      start_without_tl: z.boolean().optional(),
      /** When true, the pre-launch check looks at every card text and gates every Engineer start. Default false. */
      preflight_all_paths: z.boolean().optional(),
    })
    .optional(),
  /** The test kit of this project's product environment: the file `kits/<kit>.json` of the devd home. */
  kit: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "a kit name is letters, digits, dot, dash or underscore")
    .optional(),
  /** Commands authorized by the manager in devd home, never by repository config. */
  verification_commands: VerificationCommands,
  /** Explicit Engineer repository choices; repo remains the TL checkout. */
  repos: z
    .record(
      z.string().regex(/^[A-Za-z0-9_-]+$/),
      z.strictObject({
        path: z.string().min(1),
        verification_commands: VerificationCommands,
        /** Earlier keys of this repository: old landing records and card text still name them. */
        former_keys: z.array(z.string().regex(/^[A-Za-z0-9_-]+$/)).optional(),
      }),
    )
    .refine((r) => Object.keys(r).length > 0, "repos cannot be empty")
    .optional(),
  /** Name of an entry in `connections`. */
  connection: z.string().min(1).optional(),
  /** The tracker project that holds this project's cards. Defaults to the project's own name. */
  tracker_project: z.string().min(1).optional(),
  /**
   * The Linear team keys this project reads cards from. Unset: the one `team` of its
   * connection. Writes (`card create`) still go to the connection's `team`.
   */
  teams: z
    .array(z.string().min(1))
    .refine((keys) => new Set(keys).size === keys.length, "team keys must not repeat")
    .optional(),
  /** The listed team (`teams`, else the connection's `team`) that new cards go to. */
  card_team: z.string().min(1).optional(),
  /** The Linear project that new cards go to. Default: `tracker_project`. */
  card_project: z.string().min(1).optional(),
  /** When true, a new card needs a parent: `--parent`, else `card_parent_default`. */
  card_parent_required: z.boolean().optional(),
  /** The plan-team card id that is the parent of new cards when no `--parent` is given. */
  card_parent_default: z
    .string()
    .regex(/^[A-Z][A-Z0-9]*-\d+$/, "an issue id like TEAM-123")
    .optional(),
  /**
   * Which cards of the tracker project and teams belong to this project. Unset: every card
   * does. `label`: only cards with that label. `teams`: only cards of those teams.
   */
  owns: Owns.optional(),
  /**
   * The exact issue ids this project may start work on. Absent: every card is eligible. Empty:
   * none is. It is checked on selection, on recovery and at each Engineer start or resume.
   */
  issue_allowlist: z
    .array(z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/, "an issue id like TEAM-123"))
    .optional(),
  /** The exact name of the current milestone. Default: the lowest milestone with open cards. */
  current_milestone: z.string().min(1).optional(),
  /**
   * One epic issue id, or a non-empty list of distinct ids, earliest step first: the owner
   * focus. The current step is the earliest listed epic with an open child. Only its children
   * may start, and a card of the next step when it has no open blocker. The epics themselves
   * are never picked. It takes the place of the milestone as the focus.
   */
  focus_epic: FocusEpicId.or(
    z
      .array(FocusEpicId)
      .min(1, "the list must hold at least one issue id")
      .refine((l) => new Set(l).size === l.length, "the list must not repeat an issue id"),
  ).optional(),
  /**
   * Absolute paths, on a machine, that this project's Engineer sessions may write in addition to
   * their worktree. Default none. A path at or around the devd home, the worktrees root or
   * `~/.ssh` is refused when the config loads.
   */
  engineer_writable: z.array(z.string().refine(isAbsolute, "an absolute path")).optional(),
  /** The most Engineers of this project that run at once. Absent means no project cap. */
  max_engineers: z.number().int().min(1).optional(),
});

/** The alias of the machine devd runs on. It takes no `ssh`: nothing connects to it. */
export const HQ_MACHINE = "hq";

/** The longest a `keep_until` hold may reach ahead of now. */
export const MAX_HOLD_MS = 4 * 60 * 60_000;

const HOLD_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

/** The epoch milliseconds of an ISO-8601 UTC time, or null when `value` is not one. */
export function parseHoldTime(value: unknown): number | null {
  if (typeof value !== "string" || !HOLD_TIME.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * What a `keep_until` value does at `now`: `active` only when it is later than now and at most
 * 4 hours ahead. A past, missing or invalid time holds nothing; `too-far` holds nothing too.
 */
export function holdState(
  keepUntil: unknown,
  now: number | undefined,
): "active" | "too-far" | "none" {
  const at = parseHoldTime(keepUntil);
  if (at === null || now === undefined || at <= now) return "none";
  return at - now > MAX_HOLD_MS ? "too-far" : "active";
}

/** How to reach a machine over SSH. `key` is the private key file: absolute, or under `~/`. */
const AbsoluteOrHomePath = z
  .string()
  .min(1)
  .refine(
    (k) => isAbsolute(k) || k.startsWith("~/"),
    "an absolute path, or one that starts with ~/",
  );

const SshTarget = z.strictObject({
  host: z.string().min(1),
  user: z.string().min(1),
  key: AbsoluteOrHomePath,
  /** The ssh port. Absent means the ssh default. */
  port: z.number().int().min(1).max(65535).optional(),
});
export type SshTarget = z.infer<typeof SshTarget>;

/** Where a machine is hosted: the cloud that can start, stop and describe it. */
const Provider = z.strictObject({
  kind: z.literal("gce"),
  project: z.string().min(1),
  zone: z.string().min(1),
  instance: z.string().min(1),
  account: z.string().min(1),
  /** True when the node is on a tailscale network: doctor then reads its node key expiry. */
  tailscale: z.boolean().optional(),
});
export type ProviderConfig = z.infer<typeof Provider>;

export const EngineerRuntime = z.enum(["claude", "codex"]);
export type EngineerRuntime = z.infer<typeof EngineerRuntime>;

/** The disk limits of a machine, or of a one-machine install at the top level of the config. */
const DiskLimits = z
  .strictObject({
    warning_free_gib: z.number().int().positive().max(1024).optional(),
    critical_free_gib: z.number().int().positive().max(1024).optional(),
    docker_cache_keep_gb: z.number().int().positive().max(1024).optional(),
  })
  .refine(
    (disk) => (disk.warning_free_gib ?? 30) >= (disk.critical_free_gib ?? 15),
    "warning_free_gib must be at least critical_free_gib",
  );

const Machine = z.strictObject({
  /** How many sessions the machine may run at once. */
  slots: z.number().int().min(1),
  ssh: SshTarget.optional(),
  provider: Provider.optional(),
  /** Clone paths on the machine, by repo. */
  repos: z.record(z.string().min(1), z.array(z.string().min(1))).optional(),
  power: z.enum(["running", "stopped"]).optional(),
  /** Whether Engineers may be placed here. Default: false for `hq`, true for every other machine. */
  engineers: z.boolean().optional(),
  /** When true, an Engineer goes here only when no other machine can take it. Default: false. */
  overflow: z.boolean().optional(),
  /** Additional interactive runners approved for placement on this machine. */
  engineer_runners: z.array(EngineerRuntime).optional(),
  /** No effect. Kept so a config that sets it still loads; use `keep_until`. */
  keep_running: z.boolean().optional(),
  /**
   * The idle sweep leaves this machine running until this time (ISO-8601, UTC). A time that is
   * past, not a time, or more than 4 hours ahead of now holds nothing.
   */
  keep_until: z.string().optional(),
  disk: DiskLimits.optional(),
});

/** A string that compiles as a regular expression. */
const RegexSource = z.string().refine((text) => {
  try {
    new RegExp(text, "i");
    return true;
  } catch {
    return false;
  }
}, "a regular expression that compiles");

/** The sort keys of the pick order (see `trackers/rank.ts`). */
const ClockTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
const TimeZoneName = z.string().refine((zone) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}, "not a time zone name");

const RankKeyName = z.enum([
  "blocker",
  "urgent",
  "bug",
  "milestone",
  "priority",
  "unblocks",
  "age",
  "started",
]);
export type RankKey = z.infer<typeof RankKeyName>;

/** The effort levels `claude --effort` accepts. The one list: everything else imports it. */
export const EFFORT_LEVELS = z.enum(["low", "medium", "high", "xhigh", "max"]).options;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

type EffortRole = "em" | "tl" | "engineer" | "planner";

/** The roles that start a launch. The operator shares the EM's settings, a retro the Planner's. */
export type LaunchRole = EffortRole | "operator" | "retro";

const settingsRole = (role: LaunchRole): EffortRole =>
  role === "operator" ? "em" : role === "retro" ? "planner" : role;

const effortLevelOf = (key: string) =>
  z.enum(EFFORT_LEVELS, { error: `${key} must be one of ${EFFORT_LEVELS.join(", ")}` });

/** One role's effort: a level, or a default plus a level for each card class. */
const effortOf = (role: EffortRole) =>
  z
    .union(
      [
        effortLevelOf(`effort.${role}`),
        z.strictObject({
          default: effortLevelOf(`effort.${role}.default`).optional(),
          "1-3": effortLevelOf(`effort.${role}.1-3`).optional(),
          "4-10": effortLevelOf(`effort.${role}.4-10`).optional(),
          "11+": effortLevelOf(`effort.${role}.11+`).optional(),
        }),
      ],
      { error: `effort.${role} must be an effort level or an object of levels by card class` },
    )
    .optional();

const NEVER_DENIED = ["Bash", "Read", "Edit", "Write"];

/** A bare built-in tool name; never one an Engineer always has. */
export const ExtraToolName = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_]*$/, "must be a tool name")
  .refine((name) => !NEVER_DENIED.includes(name), {
    error: `must not be one of ${NEVER_DENIED.join(", ")}`,
  });

const noDuplicates = (names: readonly string[]) => new Set(names).size === names.length;

const DeniedTools = z
  .array(ExtraToolName)
  .max(50)
  .refine(noDuplicates, { error: "must have no duplicates" });

/** The tools a spawn may add to an Engineer, at most 20 names. */
export const ExtraTools = z
  .array(ExtraToolName)
  .max(20)
  .refine(noDuplicates, { error: "must have no duplicates" });

const SessionLimits = z.strictObject({
  /** Built-in tool names denied at each start and resume; replaces the role's default list. */
  denied_tools: DeniedTools.optional(),
  /** The context window in tokens (`claude --autocompact`). */
  context_tokens: z.number().int().min(100000).max(1000000).optional(),
  /** The percent of the window at which a session compacts. */
  autocompact_percent: z.number().int().min(1).max(100).optional(),
});

const CodexContext = z
  .strictObject({
    context_tokens: z.number().int().positive().optional(),
    autocompact_tokens: z.number().int().positive().optional(),
  })
  .refine(
    ({ context_tokens, autocompact_tokens }) =>
      context_tokens === undefined ||
      autocompact_tokens === undefined ||
      autocompact_tokens < context_tokens,
    {
      path: ["autocompact_tokens"],
      message: "autocompact_tokens must be less than context_tokens",
    },
  );

const ResumeRate = z.strictObject({
  /** Least minutes between two automatic resumes of one session. */
  min_gap_minutes: z.number().int().min(1),
  /** Most automatic resumes of one session in any rolling hour. */
  per_hour: z.number().int().min(1),
});

export const ModelName = z.string().min(1);

/** One role's model: a name, or a default plus a name for each card class. */
const RoleModel = z.union([
  ModelName,
  z.strictObject({
    default: ModelName.optional(),
    "1-3": ModelName.optional(),
    "4-10": ModelName.optional(),
    "11+": ModelName.optional(),
  }),
]);

/** The error of an old Engineer key: the key by criteria-count class, and the key that replaces it. */
const oldEngineerKey = (key: string) =>
  z
    .never({
      error: `models.engineer.${key} is an old key by criteria count; use models.engineer.<type>.<size>, for example models.engineer.bug.small (types: doc, config, bug, feature; sizes: small, medium, large)`,
    })
    .optional();

/** The model of one card type: a name for every size, or a name for each size. */
const TypeModel = z.union([
  ModelName,
  z.strictObject({
    small: ModelName.optional(),
    medium: ModelName.optional(),
    large: ModelName.optional(),
  }),
]);

/** The Engineer's start models by card type and size, with the order the models escalate in. */
const EngineerModel = z.union([
  ModelName,
  z.strictObject({
    default: ModelName.optional(),
    doc: TypeModel.optional(),
    config: TypeModel.optional(),
    bug: TypeModel.optional(),
    feature: TypeModel.optional(),
    "1-3": oldEngineerKey("1-3"),
    "4-10": oldEngineerKey("4-10"),
    "11+": oldEngineerKey("11+"),
  }),
]);

/** The cost tiers, cheapest first. The order is fixed; `refineTiers` checks it against prices. */
export const TierName = z.enum(["low", "mid", "high"]);
export type TierName = z.infer<typeof TierName>;
export const TIER_NAMES: readonly TierName[] = TierName.options;

/** One tier: the model (an alias or a name) it runs on, for each provider. */
const TierModels = z.record(z.string().min(1), ModelName).refine((m) => Object.keys(m).length > 0, {
  message: "a tier names a model for at least one provider",
});

/** The three tiers. Each one names a model for the same providers. */
const Tiers = z.strictObject({ low: TierModels, mid: TierModels, high: TierModels });

/** A bound on a count. A fact the card text does not give is unknown: a `max` accepts it, a `min` refuses it. */
const Span = z
  .strictObject({
    min: z.number().int().nonnegative().optional(),
    max: z.number().int().nonnegative().optional(),
  })
  .refine((s) => s.min !== undefined || s.max !== undefined, {
    message: "a span needs min or max",
  });

/** The conditions of one rule; every condition given must hold. */
const TierWhen = z.strictObject({
  type: z.array(CardType).min(1).optional(),
  source_files: Span.optional(),
  folders: Span.optional(),
  changed_lines: Span.optional(),
  /** Globs: holds when any path the card names matches one. */
  paths: z.array(z.string().min(1)).min(1).optional(),
  /** True: the card has a post-deploy or e2e criterion. */
  live_criterion: z.boolean().optional(),
});
export type TierWhen = z.infer<typeof TierWhen>;

const TierRule = z.strictObject({ when: TierWhen.optional(), tier: TierName });
export type TierRule = z.infer<typeof TierRule>;

/** A step-up list: one or more distinct, non-empty model names of any vendor. */
const StepUpList = z
  .array(ModelName)
  .min(1, "models.step_up needs at least one model name")
  .refine((names) => new Set(names).size === names.length, {
    message: "models.step_up holds a model name twice",
  });

/** A price of one registry model: USD per million tokens, like a price row. */
const RegistryPrice = z.strictObject({
  input: z.number().nonnegative(),
  cache_read: z.number().nonnegative(),
  cache_write: z.number().nonnegative(),
  output: z.number().nonnegative(),
});

/** One model of the registry: the alias every setting uses, its provider, its name and an optional price. */
const RegistryModel = z.strictObject({
  alias: z.string().min(1, "a model_registry alias cannot be empty"),
  provider: z.string().min(1, "a model_registry provider cannot be empty"),
  model: z.string().min(1, "a model_registry model name cannot be empty"),
  runner: EngineerRuntime.optional(),
  price: RegistryPrice.optional(),
});
export type RegistryModel = z.infer<typeof RegistryModel>;

/** The registry: aliases are distinct. */
const ModelRegistry = z
  .array(RegistryModel)
  .refine((list) => new Set(list.map((m) => m.alias)).size === list.length, {
    message: "model_registry holds an alias twice",
  });

const Models = z.strictObject({
  engineer: EngineerModel.optional(),
  tl: RoleModel.optional(),
  em: RoleModel.optional(),
  planner: RoleModel.optional(),
  /** The model of the weekly retro. Unset: the last (dearest) name of `step_up`. */
  retro: ModelName.optional(),
  /** Model names from cheapest to dearest: the order a failed Engineer run steps up in. */
  step_up: StepUpList.optional(),
});

/** Machine config, ~/.devd/config.json. Never in a repo. Unknown keys are refused. */
export const ReviewTool = z.enum(["claude", "codex", "vertex", "openrouter"]);
export type ReviewTool = z.infer<typeof ReviewTool>;

/** The review kinds that have their own reviewer list; `default` serves every other kind. */
export const ReviewKind = z.enum(["code", "spec", "pmv", "decision", "default"]);
export type ReviewKind = z.infer<typeof ReviewKind>;
export const REVIEW_KINDS = ReviewKind.options;

/** One reviewer of a list: a tool and a model name, or none for the tool's latest. */
export const ReviewerSetting = z.strictObject({
  tool: ReviewTool,
  model: z.string().min(1).nullable().optional(),
});
export type ReviewerSlot = { readonly tool: ReviewTool; readonly model: string | null };

type TickLimitKey =
  | "pass_budget_ms"
  | "reads_per_pass"
  | "tells_per_pass"
  | "groom_ms"
  | "groom_reads"
  | "slow_stages_ms"
  | "rows_budget_ms"
  | "tracker_reserve_ms"
  | "stage_reserve_ms";

/** The default of each tick pass limit, in ms except the two read counts. */
export const TICK_LIMIT_DEFAULTS: Readonly<Record<TickLimitKey, number>> = {
  pass_budget_ms: 150_000,
  reads_per_pass: 24,
  tells_per_pass: 6,
  groom_ms: 30_000,
  groom_reads: 12,
  slow_stages_ms: 25_000,
  rows_budget_ms: 45_000,
  tracker_reserve_ms: 10_000,
  stage_reserve_ms: 15_000,
};

/** The rows budget and the stage reserve must fit in the pass budget, or no pass holds them. */
function refineTickLimits(
  config: { readonly tick?: { readonly [K in TickLimitKey]?: number | undefined } | undefined },
  ctx: z.RefinementCtx,
): void {
  const t = config.tick;
  if (t === undefined) return;
  const rows = t.rows_budget_ms ?? TICK_LIMIT_DEFAULTS.rows_budget_ms;
  const reserve = t.stage_reserve_ms ?? TICK_LIMIT_DEFAULTS.stage_reserve_ms;
  const pass = t.pass_budget_ms ?? TICK_LIMIT_DEFAULTS.pass_budget_ms;
  if (rows + reserve > pass)
    ctx.addIssue({
      code: "custom",
      path: ["tick", "rows_budget_ms"],
      message: `tick.rows_budget_ms (${rows}) plus tick.stage_reserve_ms (${reserve}) must not exceed tick.pass_budget_ms (${pass})`,
    });
}

/** The shown name of the chief of staff: 1 to 40 characters, starting with a letter or digit. */
export const CHIEF_DISPLAY_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;
/** The name the chief of staff shows when none is set. */
export const DEFAULT_CHIEF_DISPLAY_NAME = "Dave";

export const Config = z
  .strictObject({
    /** Per-machine verification failure limit; unset means 10. */
    verify_failure_limit: z.number().int().positive().optional(),
    blocked: z.strictObject({ after_min: z.number().int().min(1).max(120).optional() }).optional(),
    db_path: z.string().min(1).optional(),
    log_path: z.string().min(1).optional(),
    /** The disk limits of a one-machine install; `machines.hq.disk` wins when it is set. */
    disk: DiskLimits.optional(),
    /**
     * What each model is: an alias, its provider, its model name and an optional price. When it
     * is set, every model setting names an alias of it; when it is not, a setting holds a raw name.
     */
    model_registry: ModelRegistry.optional(),
    /** The models of each cost tier, per provider. When it is set, tiers choose an Engineer's model. */
    tiers: Tiers.optional(),
    /** The highest tier any launch, step-up or TL choice may use. Default `mid`. */
    max_tier: TierName.optional(),
    /** Rules that suggest a tier for a card, in order: the first match wins. Unset: the built-in rules. */
    tier_rules: z.array(TierRule).optional(),
    /** The tier of a card that matches no rule. Default `mid`. */
    default_tier: TierName.optional(),
    /** The tick tells the TL once when a card has used more review rounds than this. Default 5. */
    step_up_rounds: z.number().int().positive().optional(),
    /** Host-local provider settings for interactive Engineers. */
    engineer_runners: z
      .strictObject({
        codex: z
          .strictObject({
            home: z.string().refine(isAbsolute, "an absolute path"),
            /** The worker's host policy controls destinations when shell networking is enabled. */
            network_access: z.boolean().optional(),
            /** How many steps up a card may make on this runner before it goes to the TL. */
            max_escalations: z.number().int().positive().optional(),
          })
          .optional(),
        claude: z
          .strictObject({
            /** How many steps up a card may make on this runner before it goes to the TL. */
            max_escalations: z.number().int().positive().optional(),
          })
          .optional(),
      })
      .optional(),
    /** The model every role session runs. `devd spawn` refuses to start one without it. */
    claude_model: z.string().min(1).optional(),
    /**
     * True after the user said yes in `devd init` to Claude sessions in bypass permissions mode.
     * devd sets it only from that answer. With it, each session starts without Claude's warning screen.
     */
    claude_bypass_accepted: z.boolean().optional(),
    /** The model of the verifier session. Default `claude-sonnet-5-5`; Opus is refused. */
    verifier_model: z.string().min(1).optional(),
    /** The model of a role, and of each card class of an Engineer; `claude_model` is the fallback. */
    models: Models.optional(),
    /**
     * The model every code review runs: a model name, or `latest` for the review tool's own
     * default model. Per machine, so a VM changes it by editing this file.
     */
    review_model: z.string().min(1).optional(),
    /** The tool that runs a review: `claude` (default) or `codex`. */
    review_tool: ReviewTool.optional(),
    /** The Google Cloud project and region a `vertex` reviewer calls. Login is the host's own. */
    vertex_project: z.string().min(1).optional(),
    vertex_region: z.string().min(1).optional(),
    /**
     * `devd staging-signin`: the Google Cloud project that holds the staging sign-in secret, and
     * the base email addresses whose plus-addresses may sign in. Per machine; never the secret.
     */
    staging_signin: z
      .strictObject({
        secret_project: z.string().min(1),
        bases: z.array(z.email()).min(1),
        /** The https origin of the staging API. The command calls no other host. */
        api: z.url({ protocol: /^https$/ }).optional(),
        /** The id of the secret that holds the sign-in secret. */
        secret_id: z.string().min(1).optional(),
        /** The localStorage keys of the web app's session. */
        storage_keys: z
          .strictObject({ access: z.string().min(1), refresh: z.string().min(1) })
          .optional(),
      })
      .optional(),
    /**
     * `devd staging-logs`: the Google Cloud project and the services whose logs it reads. Per
     * machine. Unset: the command refuses.
     */
    staging_logs: z
      .strictObject({
        project: z.string().min(1).optional(),
        services: z.array(z.string().min(1)).min(1).optional(),
      })
      .optional(),
    /** The name of the environment variable that holds the OpenRouter key; never the key. */
    openrouter_key_var: z.string().min(1).optional(),
    /**
     * The reviewers of each review kind, in the order they are tried. A kind with no entry uses
     * `default`. When present it replaces `review_tool` and `review_model`.
     */
    reviewers: z.partialRecord(ReviewKind, z.array(ReviewerSetting).min(1)).optional(),
    /** Legacy setting accepted for compatibility; use `tick.triage.daily_cap`. */
    pane_check_daily_cap: z.number().int().min(0).optional(),
    /**
     * The most Engineer sessions that run at once on all machines together. Absent: no total
     * cap. The slots of each machine still apply.
     */
    maxEngineers: z.number().int().min(1).optional(),
    /**
     * The most verifiers that run on HQ at once for cards whose post-deploy criterion has
     * `host: hq`. Default 1. A verifier over the limit waits for a later pass.
     */
    hq_verifier_slots: z.number().int().min(1).optional(),
    connections: z.record(z.string().min(1), Connection).optional(),
    /**
     * The approved design document: its tracker document id and the connection whose key
     * reads it. Unset: no design is read and reviews and verifiers start as before.
     */
    design_doc: z.strictObject({ id: z.string().min(1), connection: z.string().min(1) }).optional(),
    projects: z.record(z.string().min(1), Project).optional(),
    spec: SpecSettings.optional(),
    /** The machines sessions may run on, by alias. `hq` is the machine devd runs on. */
    machines: z.record(z.string().min(1), Machine).optional(),
    release: z
      .strictObject({
        sync_machines: z.array(z.string().min(1)).min(1).optional(),
        /** The GitHub repo (owner/name) that publishes releases; `DEVD_RELEASE_REPO` wins. Unset: no published-release check. */
        repo: z.string().min(1).optional(),
        /** The Claude Code plugin id (name@marketplace) that carries the hooks. Unset: no plugin step or check. */
        plugin_id: z.string().min(1).optional(),
      })
      .optional(),
    /** The disk cleanup that `devd machine sync` installs. */
    cleanup: z
      .strictObject({
        /** Hours between two runs, 1 to 24. Default 1. */
        interval_hours: z.number().int().min(1).max(24).optional(),
        /** Days a dead tmux socket file must be old before it goes. Whole number, 1 or more. Default 1. */
        retention_days: z.number().int().min(1).optional(),
        /** `archive` (default) compresses an old transcript folder; `delete` removes it. */
        transcripts: z.enum(["archive", "delete"]).optional(),
        /** Days an archived transcript folder is kept. Whole number, 1 or more. Default 14. */
        transcript_archive_days: z.number().int().min(1).optional(),
      })
      .optional(),
    /**
     * The idle sweep. `idle_minutes` is how long a machine must have no session before devd
     * stops it. Default 30. Read at each poll.
     */
    sweep: z
      .strictObject({
        idle_minutes: z.number().int().positive().optional(),
        /** False: the sweep stops no machine. Default true. `hq` is never stopped either way. */
        enabled: z.boolean().optional(),
        /** A machine is busy when its 1-minute load is at least this times its cores. Default 0.25. */
        load_fraction: z.number().gt(0).max(4).optional(),
        /** The pre-stop read cancels the stop when the 1-minute load is above this. Default 2.0. */
        load_limit: z.number().positive().optional(),
        /** Cloud VMs the unlisted-VM check never reports, by name. Default: none. */
        allow_vms: z.array(z.string().min(1)).optional(),
        /** Hours a running machine may have had no session before it wakes the EM. Default 6. */
        idle_wake_hours: z.number().positive().optional(),
      })
      .optional(),
    /**
     * The context window and the auto-compact percent of the sessions of each role. Read at
     * each start and resume. Unset: `tl` and `em` get 150000 and 80; an Engineer gets none.
     */
    sessions: z
      .strictObject({
        engineer: SessionLimits.extend({
          codex: CodexContext.optional(),
          /** The only tools `devd spawn engineer --tool` may add. Unset: none. */
          extra_tools: ExtraTools.optional(),
          /**
           * Hosts an Engineer's Bash sandbox may reach, added to the default list. The sandbox
           * runs on standalone macOS only.
           */
          allowed_hosts: z.array(z.string().min(1)).optional(),
        }).optional(),
        tl: SessionLimits.extend({ resume_rate: ResumeRate.optional() }).optional(),
        em: SessionLimits.extend({ resume_rate: ResumeRate.optional() }).optional(),
        planner: SessionLimits.optional(),
      })
      .optional(),
    /**
     * The effort level of the sessions of each role. Read at each start and resume. Unset:
     * `tl` and `em` get medium; an Engineer gets none, so it keeps what
     * it inherits.
     */
    effort: z
      .strictObject({
        em: effortOf("em"),
        tl: effortOf("tl"),
        engineer: effortOf("engineer"),
        planner: effortOf("planner"),
      })
      .optional(),
    /**
     * Engineer limits. `max_context_tokens` stops an Engineer whose latest turn held more context
     * than this and asks the TL to split or continue the card. Default 400000; 0 turns it off.
     */
    engineer: z
      .strictObject({
        max_context_tokens: z.number().int().nonnegative().optional(),
        /**
         * The context of an Engineer's latest turn above which its first `devd review` of a run
         * is held until it writes handoff notes and continues in a new conversation. Default
         * 100000; 0 turns it off.
         */
        handoff_context_tokens: z.number().int().nonnegative().optional(),
      })
      .optional(),
    /** The chief of staff's audit loop (the em session). */
    chief_of_staff: z
      .strictObject({
        /** The minutes between loops, 5 to 1440. Default 30. */
        loop_minutes: z.number().int().min(5).max(1440).optional(),
        /**
         * True: the chief of staff is the only standing session, and reads what is sent to a tech
         * lead or to `ops`. Default: true on a one-machine install, false with `machines`.
         */
        alone: z.boolean().optional(),
        /** The name the Claude app shows for the chief of staff. Default Dave. */
        display_name: z.string().regex(CHIEF_DISPLAY_NAME).optional(),
      })
      .optional(),
    /** Engineering-manager settings. */
    em: z
      .strictObject({
        /** Projects covered by the EM for landed notices. Absent means all projects. */
        projects: z.array(z.string().min(1)).optional(),
        /** Not read since the timed EM wake went; kept so an existing config still parses. */
        wake_interval_seconds: z.number().int().min(60).optional(),
        /** The gap between the digests. Default 3600; 43200 with the operator split on. */
        digest_interval_seconds: z.number().int().min(60).optional(),
        /** With the operator split on: the local time `HH:MM` of the one digest of the day. Default 06:00. */
        digest_at: ClockTime.optional(),
        /** The gap between reminders of the owner requests that are still open. Default 30. */
        owner_reminder_minutes: z.number().int().min(1).optional(),
        /** The start of the owner's quiet hours, `HH:MM` local. Default 22:00. */
        quiet_start: ClockTime.optional(),
        /** The end of the owner's quiet hours, `HH:MM` local. Default 08:00. */
        quiet_end: ClockTime.optional(),
        /** The owner's IANA time zone. Default UTC, only as the last fallback. */
        timezone: TimeZoneName.optional(),
      })
      .optional(),
    /**
     * The retro: one model session per period that merges cause names meaning the same thing,
     * and one stored reading of the measures. Off unless `enabled` is true. `every` is `day`
     * (the default: one run per calendar day, `weekday` ignored) or `week` (one per ISO week).
     * The weekday is 0 (Sunday) to 6; the hour is 0 to 23, both in the owner's time zone.
     */
    retro: z
      .strictObject({
        enabled: z.boolean().optional(),
        every: z.enum(["day", "week"]).optional(),
        weekday: z.number().int().min(0).max(6).optional(),
        hour: z.number().int().min(0).max(23).optional(),
        /**
         * The limits of the daily measures (`devd metrics slow-loop`); a key that is not set
         * keeps its default. A share is in percent. `role_tokens`, `engineer_context`,
         * `tl_pending`, `relayed`, `chains`, `none_turns` and `card_tokens` (a multiple of the
         * median) are breached above the limit; `ask_share` and `owner_decisions` below it.
         */
        thresholds: z
          .strictObject({
            role_tokens: z.number().min(0).optional(),
            card_tokens: z.number().min(0).optional(),
            engineer_context: z.number().min(0).optional(),
            tl_pending: z.number().min(0).optional(),
            ask_share: z.number().min(0).optional(),
            relayed: z.number().min(0).optional(),
            chains: z.number().min(0).optional(),
            none_turns: z.number().min(0).optional(),
            owner_decisions: z.number().min(0).optional(),
          })
          .optional(),
        /** The project whose tracker gets the fix cards of the retro. Unset: no card is filed. */
        fix_project: z.string().min(1).optional(),
      })
      .optional(),
    /** The pick order of ready cards. */
    rank: z
      .strictObject({
        /** The sort keys, first to last. A key that is not listed is not used. Default: blocker, urgent, milestone, bug, priority, unblocks, age. */
        keys: z
          .array(RankKeyName)
          .min(1)
          .refine((keys) => new Set(keys).size === keys.length, {
            message: "rank.keys must not repeat a key",
          })
          .optional(),
      })
      .optional(),
    /** The no-progress rule of `devd tick`: it stops an Engineer that made none, and parks its card. */
    watchdog: z
      .strictObject({
        /** Minutes without progress after which the Engineer is stopped. Default 30; 0 turns the rule off. */
        minutes: z.number().int().min(0).optional(),
        /** Minutes with no tool call and no output after which an Engineer is stopped, after one nudge, and its card stays In Progress to be resumed. Default 10; 0 turns the rule off. */
        idle_minutes: z.number().int().min(0).optional(),
        /** Minutes an Engineer may stay without progress after the idle nudge before it is stopped. Default 5. */
        nudge_minutes: z.number().int().positive().optional(),
        /** Idle stops of one card in a row after which the card is parked and the EM is asked. Default 3. */
        idle_repeat_limit: z.number().int().min(1).optional(),
        /** Cards the rules never stop. */
        exempt_cards: z.array(z.string().min(1)).optional(),
      })
      .optional(),
    /** `devd tick`, the lead's loop. Read it with `tickIntervalSeconds`. */
    tick: z
      .strictObject({
        /** Seconds an Engineer pane may stand unchanged, with no tool running, before the VM idle stop counts the session as idle. Default 1800. A test seam. */
        session_stuck_seconds: z.number().int().min(1).optional(),
        /** The seconds between `devd poll` runs, and so between tick passes. `devd poll --install` writes it to the timer. Default 60. */
        interval_seconds: z.number().int().min(1).optional(),
        /** Who a flag goes to, first to last. Default `["tl", "em", "owner"]`; a level that is down is skipped. */
        escalate_to: z
          .array(EscalationLevel)
          .min(1)
          .refine((l) => new Set(l).size === l.length, "each level once")
          .optional(),
        /** The `tick.run`s an open flag waits after a notice before it moves up. Default 3. */
        escalate_after_ticks: z.number().int().min(1).optional(),
        /** Minutes a finished Engineer waits for HQ verify before `devd tick` wakes the EM. Default 30. */
        waiting_wake_min: z.number().positive().optional(),
        /** Minutes between probes of a provider held for a usage limit whose text names no reset time. Default 30. */
        limit_probe_minutes: z.number().int().min(1).optional(),
        /** Minutes a current milestone with only leftover cards waits before it is flagged as stuck. Default 60. */
        stuck_after_minutes: z.number().int().min(1).optional(),
        /** Minutes after which a stop that is unmet, unreadable or held opens one blocker. Default 240. */
        escalate_minutes: z.number().int().min(1).optional(),
        /** The notices `devd tick` sends per project in any rolling hour; the rest are held. Default 10. */
        notices_per_hour: z.number().int().min(1).optional(),
        /** A landing older than this many days is not flagged for a missing closeout. Default 2. */
        closeout_max_age_days: z.number().min(0).optional(),
        /** The project whose merged `Release <version>` card makes devd install that version. */
        release_project: z.string().min(1).optional(),
        /** The failed passes in a row after which a tick step is held alone. Default 3. */
        step_error_limit: z.number().int().min(1).optional(),
        /** The minutes between two runs of a held step. Default 10. */
        step_retry_minutes: z.number().int().min(1).optional(),
        /** Only `false` is valid: `devd config set tick.paused false` resumes a paused tick. */
        paused: z.literal(false).optional(),
        /** When true, `devd tick` launches the live TL exit matrix once after a release is installed. */
        matrix: z.boolean().optional(),
        /** When true, `devd tick` starts an Engineer for each Ready card. Default false. */
        auto_spawn: z.boolean().optional(),
        /** When true, the tick starts a ready card's Engineer with no live TL. Default false. */
        start_without_tl: z.boolean().optional(),
        /** The wakes per project in any 60 minutes for a Backlog card to groom. Default 2; 0 is off. */
        groom_wakes_per_hour: z.number().int().min(0).optional(),
        /** The ready cards below which the TL is woken to groom the backlog. Default 5; 0 is off. */
        ready_floor: z.number().int().min(0).optional(),
        /**
         * The limits of one tick pass, each a positive integer. Absent: the default of
         * `TICK_LIMIT_DEFAULTS`. Read with `tickLimits`; a pass reads them as it starts.
         */
        pass_budget_ms: z.number().int().min(1).optional(),
        reads_per_pass: z.number().int().min(1).optional(),
        tells_per_pass: z.number().int().min(1).optional(),
        groom_ms: z.number().int().min(1).optional(),
        groom_reads: z.number().int().min(1).optional(),
        slow_stages_ms: z.number().int().min(1).optional(),
        rows_budget_ms: z.number().int().min(1).optional(),
        tracker_reserve_ms: z.number().int().min(1).optional(),
        stage_reserve_ms: z.number().int().min(1).optional(),
        /** The most groom model units (systemd units `devd-groom-*`) that run at once. Default 3. */
        groom_max_concurrent: z.number().int().min(1).optional(),
        /** The hours after a landing at which devd reads the card's symptom query again. Default 24. */
        symptom_hours: z.number().positive().optional(),
        /** Minutes between two audits of the card cache against a tracker listing. Default 30. */
        cache_audit_minutes: z.number().int().min(1).optional(),
        /** The cached cards a pass re-reads in full to audit the cache. Default 2. */
        cache_audit_reads: z.number().int().min(1).optional(),
        /** The seconds one base check run may take (`src/tick/base-red.ts`). Default 600. */
        base_red_timeout_seconds: z.number().int().min(1).optional(),
        /**
         * Regular expressions (case-insensitive) that mark the Claude usage-limit message in a
         * pane. Read with `tickUsageLimitPatterns`.
         */
        usage_limit_patterns: z.array(RegexSource).optional(),
        /**
         * The cheap model that reads a changed pane after the code audit. Read with
         * `tickTriage`. `daily_cap` is the calls started per UTC day; 0 turns triage off.
         */
        triage: z
          .strictObject({
            /** A name in the registry of `src/tick/triage-providers`. Default `claude`. */
            provider: z
              .string()
              .refine(triageProviderKnown, {
                message: "tick.triage.provider names no triage provider",
              })
              .optional(),
            /** The model the provider runs. Default `haiku`. */
            model: z.string().min(1).optional(),
            /** The most calls started in a UTC day. Default 200. */
            daily_cap: z.number().int().min(0).optional(),
          })
          .optional(),
      })
      .optional(),
    /** The model that answers a held question, and how many calls it may make a day. */
    answerer: z
      .strictObject({
        model: z.string().min(1),
        daily_cap: z.number().int().min(0).default(200),
        /**
         * The recipients it answers for: `em`, `tl` (every `tl:<project>`) and `ops`.
         * Unset: `["em", "tl"]`. The daily cap is shared by all of them.
         */
        recipients: z.array(z.enum(["em", "tl", "ops"])).optional(),
      })
      .optional(),
    /**
     * The ask kinds the ask worker answers instead of the poll answerer. Empty or unset: none.
     * Removing a kind from the list gives it back to the poll answerer.
     */
    ask_worker: z
      .strictObject({
        kinds: z
          .array(
            z.string().refine((k) => askKindSpec(k) !== null, {
              message: "is not a kind of ask",
            }),
          )
          .default([]),
      })
      .optional(),
    /**
     * A shadow of the answerer: the model records what it would answer to the verifier's
     * cannot-check ask of the listed projects, and acts on nothing. Absent: off.
     */
    answerer_shadow: z
      .strictObject({
        model: z.string().min(1),
        projects: z.array(z.string().min(1)).min(1),
        daily_cap: z.number().int().min(0).default(50),
      })
      .optional(),
    /**
     * The decider of new blocks: for each new block of a listed project, a fresh decider session
     * of another model decides, and devd gives the decision to the worker. The tech lead sees only
     * a block that the decider does not settle. `daily_usd` is the most it may spend in a UTC day.
     * Absent: off.
     */
    block_decider: z
      .strictObject({
        projects: z.array(z.string().min(1)).min(1),
        daily_usd: z.number().positive(),
      })
      .optional(),
    /** Settings of the Claude Code hooks. */
    hook: z
      .strictObject({
        /**
         * The minutes a TL or EM Stop hook and prompt hook hold pending messages, from the
         * oldest one, before they deliver them in one block. 0: no batching. Default 10.
         * Read at each delivery check.
         */
        batch_minutes: z
          .strictObject({
            tl: z.number().int().min(0).optional(),
            em: z.number().int().min(0).optional(),
          })
          .optional(),
      })
      .optional(),
    /** Settings of the ask escalation in `devd poll`. */
    ask: z
      .strictObject({
        /**
         * The minutes an ask to the level waits for an answer before `devd poll` asks the
         * next level up. Default 30. Read on every poll pass. The wait of an ask at `ops` is the
         * `em` value: ops stands in the place of em when the operator split is on.
         */
        escalate_minutes: z
          .strictObject({
            tl: z.number().int().min(1).optional(),
            em: z.number().int().min(1).optional(),
            lead: z.number().int().min(1).optional(),
          })
          .optional(),
      })
      .optional(),
    /**
     * When a message wakes its recipient, by urgency. `now`: in the tick that sees it. `later`:
     * at the recipient's next wake, or after `later_after_min` minutes when none comes first.
     */
    messages: z
      .strictObject({
        wake: z
          .strictObject({
            high: z.enum(["now", "later"]).optional(),
            med: z.enum(["now", "later"]).optional(),
            low: z.enum(["now", "later"]).optional(),
          })
          .optional(),
        later_after_min: z.number().int().min(0).optional(),
        /** Removed: the route table in code decides which kinds are stored as read. */
        quiet_kinds: z
          .never({ error: "messages.quiet_kinds is replaced by the route table" })
          .optional(),
      })
      .optional(),
    /**
     * The split of the EM session. On: the session at em is the owner's chief of staff and the
     * operator session at ops gets the machine traffic. Off (default): nothing changes.
     */
    operator: z
      .strictObject({
        enabled: z.boolean().default(false),
      })
      .optional(),
    /** Settings of `devd inbox`. */
    inbox: z
      .strictObject({
        /** The minutes `devd inbox --wait` waits for a message. 0: no limit. Default 0. */
        wait_minutes: z.number().int().min(0).default(0),
      })
      .optional(),
    /**
     * The daily gate-time check of `devd poll` on HQ. Unset: all defaults, and the check is on.
     * It files one "Cut the test time" card when the gate median drifts.
     */
    gate_check: z
      .strictObject({
        /** The gate ceiling in seconds. Default 300. */
        ceiling_s: z.number().int().positive().optional(),
        /** The drift alert: percent of the ceiling. Default 90. */
        alert_percent: z.number().int().min(1).max(100).optional(),
        /** The drift alert: growth over 7 days, in percent. Default 10. */
        growth_percent: z.number().int().min(1).max(1000).optional(),
        /** The least time between two checks, in hours. Default 24. */
        interval_hours: z.number().int().min(1).max(168).optional(),
        /** The fewest passing verifies a median needs. Default 3. */
        min_verifies: z.number().int().min(1).max(100).optional(),
      })
      .optional(),
    /** The percent of memory available under which HQ tells the owner. Default 10. */
    memory_low_percent: z.number().int().min(1).max(80).optional(),
    /** How a worker machine reaches HQ. */
    hq: SshTarget.optional(),
    /**
     * The Engineers this machine takes at once. HQ writes it on a worker, from
     * `machines.<name>.slots` of its own config; do not set it by hand.
     */
    engineer_slots: z.number().int().min(1).optional(),
    /** Whether HQ stores the text of owner prompts. Read on HQ only. Default true. */
    owner_prompt_capture: z.boolean().optional(),
    /** The days HQ keeps owner prompt text. 0: none is stored. Default 90. */
    owner_prompt_retention_days: z.number().int().min(0).optional(),
    /**
     * The tracker key file on HQ. Only devd on HQ reads it, to move a landed card to Done
     * and post its closeout. The key is never put in a session environment.
     */
    linear: z.strictObject({ key_file: z.string().min(1) }).optional(),
    /**
     * Spend caps in USD at list prices. `card_usd` stops a card's Engineer when the card's cost
     * passes it; `day_usd` starts no new Engineer once the UTC day's cost passes it. Unset: no cap.
     */
    spend: z
      .strictObject({
        card_usd: z.number().positive().optional(),
        day_usd: z.number().positive().optional(),
        /**
         * Daily caps on provider spend that the owner recorded, by cap name. An `owner-need add
         * --kind spend --cap <name> --usd <n>` that fits the UTC day's remaining amount is
         * granted by devd; `decision` is the recorded decision id, for the audit line. No name:
         * no cap, and the ask goes to a person. devd does not meter the spend: the grants are the ledger.
         */
        provider_caps: z
          .record(
            z.string().min(1),
            z.strictObject({ day_usd: z.number().positive(), decision: z.string().min(1) }),
          )
          .optional(),
      })
      .optional(),
    /** Usage settings. `weekly_limit` is the tokens a UTC week allows; unset: no share. */
    usage: z
      .strictObject({
        weekly_limit: z.number().positive().optional(),
        /** The share of `weekly_limit`, in percent, at which the digest warns once a week. Default 80. */
        warn_percent: z.number().int().min(1).max(99).optional(),
        /**
         * USD per million tokens, by runtime then model. The first load copies each row into
         * `~/.devd/prices.json` with that day as its `effective_from`; a later edit of the row
         * here changes nothing. Add new prices with `devd prices update`. `priceTable` still
         * reads these rows for the eval budget guard. A model with no row is unpriced. A row may also hold `context_tokens` and `max_output_tokens`; nothing reads
         * them.
         */
        /** No longer read: a row's date is its `effective_from` in `~/.devd/prices.json`. Kept so an old config loads. */
        prices_date: z.iso.date().optional(),
        /**
         * The billing provider of a tool, when it is not the tool's own default: a map from tool
         * (`claude`, `codex`) to `anthropic`, `vertex`, `openai` or `google`. Read with
         * `providerOf` in `src/metrics/provider.ts`.
         */
        routes: z
          .record(z.string(), z.enum(["anthropic", "vertex", "openai", "google"]))
          .optional(),
        prices: z
          .record(
            z.string(),
            z.record(
              z.string(),
              z.strictObject({
                input: z.number().nonnegative(),
                cache_read: z.number().nonnegative(),
                cache_write: z.number().nonnegative(),
                output: z.number().nonnegative(),
                context_tokens: z.number().int().positive().optional(),
                max_output_tokens: z.number().int().positive().optional(),
              }),
            ),
          )
          .optional(),
      })
      .optional(),
    /** The owner channel. Unset: no push. */
    owner_push: z
      .strictObject({
        telegram_file: z
          .never({ error: "Telegram support was removed; delete this key" })
          .optional(),
        /** Minutes between the reminders of an open BLOCKED ask. Default 120. */
        blocker_reminder_minutes: z.number().int().min(5).optional(),
        /**
         * The base URL of an HTTP owner transport (`POST <url>/send`, `POST <url>/receive`)
         * of the owner channel. Unset: no owner channel.
         */
        transport_url: z.url().optional(),
      })
      .optional(),
    /** How owner-bound text reads. */
    owner: z
      .strictObject({
        /**
         * `plain`: card ids, criteria, branch and worktree names, file paths, command lines,
         * pane text and escalation chains are stripped from each text on its way out; the
         * store keeps the full text. Default: the full text.
         */
        audience: z.enum(["plain", "full"]).optional(),
      })
      .optional(),
    /** Limits on what the EM pushes to the owner. */
    push: z
      .strictObject({
        /** The EM tells to the owner delivered in a rolling hour. Default 4. */
        max_per_hour: z.number().int().min(1).optional(),
      })
      .optional(),
  })
  .superRefine((config, ctx) => {
    for (const [alias, machine] of Object.entries(config.machines ?? {})) {
      const local = alias === HQ_MACHINE;
      if (local && machine.ssh !== undefined)
        ctx.addIssue({
          code: "custom",
          path: ["machines", alias, "ssh"],
          message: `the machine "${HQ_MACHINE}" is this machine and takes no ssh`,
        });
      if (!local && machine.ssh === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["machines", alias, "ssh"],
          message: "a machine other than hq needs ssh: {host, user, key}",
        });
    }
    refineConnectionApps(config, ctx);
    refineModelAliases(config, ctx);
    refineLeadPolicies(config, ctx);
    const refused = verifierModelRefusal(config.verifier_model, config.model_registry);
    if (refused !== null)
      ctx.addIssue({ code: "custom", path: ["verifier_model"], message: refused });
    refineTiers(config, ctx);
    refineRepositories(config, ctx);
    refineReleaseMachines(config, ctx);
    refineReleaseProject(config, ctx);
    refineProjects(config, ctx);
    refineTickLimits(config, ctx);
  });
export type Config = z.infer<typeof Config>;

/** The disk limits of the machine `hq`: its own entry, else the top-level `disk`. */
export const hqDisk = (config: Pick<Config, "machines" | "disk">) =>
  config.machines?.[HQ_MACHINE]?.disk ?? config.disk;

/**
 * The tracker projects a devd project reads and writes: its `tracker_project` and its
 * `card_project`, each when set, each an id or a name. Undefined when it sets neither: the
 * project then reads by team and `owns` alone. The project's own name is never a member.
 */
/**
 * The projects of a config that name a connection and set no `owns`: devd changes nothing in
 * them. A worker (a config with an `hq` block) holds no tracker write, so it has none.
 */
export function ownsUnsetProjects(config: Config): string[] {
  if (config.hq !== undefined) return [];
  return Object.entries(config.projects ?? {})
    .filter(([, p]) => p.connection !== undefined && p.owns === undefined)
    .map(([name]) => name);
}

/** The line that `devd doctor` and `devd config check` print for a project with no `owns`. */
export function ownsUnsetLine(project: string): string {
  return `${project}: owns is not set; devd changes nothing; add one: devd config owns add --project ${project} teams <PREFIX>`;
}

export function trackerProjectSet(
  project:
    | {
        readonly tracker_project?: string | undefined;
        readonly card_project?: string | undefined;
      }
    | undefined,
): readonly string[] | undefined {
  const members = [project?.tracker_project, project?.card_project].filter(
    (m): m is string => m !== undefined,
  );
  return members.length === 0 ? undefined : [...new Set(members)];
}

type CardKey = "card_team" | "card_project" | "card_parent_required" | "card_parent_default";
const CARD_KEYS: readonly CardKey[] = [
  "card_team",
  "card_project",
  "card_parent_required",
  "card_parent_default",
];

/** Each project names a connection that exists, and its card keys fit that connection. */
function refineProjects(
  config: {
    readonly projects?:
      | Record<
          string,
          Partial<Record<CardKey, unknown>> & {
            connection?: string | undefined;
            teams?: readonly string[] | undefined;
            tracker_project?: string | undefined;
            card_project?: string | undefined;
            owns?: Owns | undefined;
          }
        >
      | undefined;
    readonly connections?: Record<string, Connection> | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  refineOverlap(config, ctx);
  for (const [name, project] of Object.entries(config.projects ?? {})) {
    const connection = project.connection;
    if (connection !== undefined && !Object.hasOwn(config.connections ?? {}, connection)) {
      ctx.addIssue({
        code: "custom",
        path: ["projects", name, "connection"],
        message: `no connection named "${connection}"`,
      });
      continue;
    }
    if (connection !== undefined && config.connections?.[connection]?.kind === "file") {
      if ((project.teams ?? []).length === 0)
        ctx.addIssue({
          code: "custom",
          path: ["projects", name, "teams"],
          message: "a project of a file connection lists the team keys it reads in teams",
        });
    }
    refineCardTarget(
      name,
      project,
      connection === undefined ? undefined : config.connections?.[connection],
      ctx,
    );
  }
}

type OverlapScope = {
  readonly name: string;
  readonly workspace: string;
  readonly trackers: readonly string[];
  readonly teams: readonly string[];
  readonly owns: Owns | undefined;
};

/** What a Linear project reads: its workspace, tracker project set and read teams. */
function overlapScopes(config: {
  readonly projects?:
    | Record<
        string,
        {
          connection?: string | undefined;
          teams?: readonly string[] | undefined;
          tracker_project?: string | undefined;
          card_project?: string | undefined;
          owns?: Owns | undefined;
        }
      >
    | undefined;
  readonly connections?: Record<string, Connection> | undefined;
}): OverlapScope[] {
  const out: OverlapScope[] = [];
  for (const [name, project] of Object.entries(config.projects ?? {})) {
    if (
      project.connection === undefined ||
      !Object.hasOwn(config.connections ?? {}, project.connection)
    )
      continue;
    const connection = config.connections?.[project.connection];
    if (connection?.kind !== "linear") continue;
    out.push({
      name,
      workspace: connection.workspace,
      trackers: trackerProjectSet(project) ?? [name],
      teams: project.teams ?? teamsOf(connection),
      owns: project.owns,
    });
  }
  return out;
}

/** The teams an `owns` names, or undefined when it names none. */
function ownedTeams(owns: Owns | undefined): readonly string[] | undefined {
  return owns?.teams === undefined ? undefined : ownsValues(owns, "teams");
}

/**
 * Two projects of one workspace that share a tracker project and a read team each list the
 * other's cards. They load only when both set `owns.teams` with no team in common: a card has one
 * team, so it has one owner. A label cannot give that, as a card can carry two.
 */
function refineOverlap(config: Parameters<typeof overlapScopes>[0], ctx: z.RefinementCtx): void {
  const scopes = overlapScopes(config);
  for (const [i, a] of scopes.entries()) {
    for (const b of scopes.slice(i + 1)) {
      if (a.workspace !== b.workspace) continue;
      const trackers = a.trackers.filter((t) => b.trackers.includes(t));
      const teams = a.teams.filter((t) => b.teams.includes(t));
      if (trackers.length === 0 || teams.length === 0) continue;
      const x = ownedTeams(a.owns);
      const y = ownedTeams(b.owns);
      if (x !== undefined && y !== undefined && !x.some((t) => y.includes(t))) continue;
      ctx.addIssue({
        code: "custom",
        path: ["projects", b.name],
        message: `projects ${a.name} and ${b.name} overlap: both read workspace ${a.workspace}, tracker project ${trackers.join(", ")} and team ${teams.join(", ")}, so one card is in both; set owns.teams on both projects with no team in common, or merge the projects`,
      });
    }
  }
}

/**
 * The card keys of a project need a Linear connection, and `card_team` is one of the
 * teams the project lists (else the connection's own team).
 */
function refineCardTarget(
  name: string,
  project: Partial<Record<CardKey, unknown>> & {
    teams?: readonly string[] | undefined;
  },
  connection: Connection | undefined,
  ctx: z.RefinementCtx,
): void {
  const set = CARD_KEYS.filter((k) => project[k] !== undefined);
  if (set.length === 0) return;
  if (connection?.kind !== "linear") {
    for (const key of set) {
      ctx.addIssue({
        code: "custom",
        path: ["projects", name, key],
        message: `${key} needs a project whose connection is of kind linear`,
      });
    }
    return;
  }
  const listed = project.teams ?? [connection.team];
  const team = project.card_team;
  if (typeof team === "string" && !listed.includes(team)) {
    ctx.addIssue({
      code: "custom",
      path: ["projects", name, "card_team"],
      message: `card_team "${team}" is not a listed team; the listed teams are: ${listed.join(", ")}`,
    });
  }
}

/** A price row: USD per million tokens. */
export type Price = {
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
};
/** Price rows by runtime, then exact model id. */
export type PriceTable = Readonly<Record<string, Readonly<Record<string, Price>>>>;

/** The billing route of a price row: who bills the tokens, not which CLI ran them. */
export type PriceProvider = "anthropic" | "vertex" | "openai" | "google";

/**
 * One dated price: USD per million tokens for a provider and model, in force from the UTC date
 * `effective_from` until a later row of the same provider and model. Rows are only appended.
 */
export type PriceRow = Price & {
  readonly provider: string;
  readonly model: string;
  readonly effective_from: string;
  readonly source: string;
};

/** The `effective_from` of the seed rows: early, so a turn logged before they were set still prices. */
export const SEED_EFFECTIVE_FROM = "2026-01-01";

/**
 * The prices devd ships, one dated row per priced model. A model with no known published price
 * has no row here: it stays unpriced until the owner runs `devd prices update`. `cache_write` is
 * the 1-hour rate (2x input), the upper bound of a cache write.
 */
export const SEED_PRICES: readonly PriceRow[] = [
  ...seedPair("claude-sonnet-5-5", { input: 2, cache_read: 0.1, cache_write: 4, output: 10 }),
  ...seedPair("claude-opus-5-5", { input: 4, cache_read: 0.2, cache_write: 8, output: 20 }),
  ...seedPair("claude-haiku-4-5-20251001", {
    input: 1,
    cache_read: 0.1,
    cache_write: 2,
    output: 5,
  }),
  seedRow(
    "claude-haiku-5-5",
    { input: 1, cache_read: 0.1, cache_write: 2, output: 5 },
    "2026-11-27",
    "assumed equal to claude-haiku-4-5, not a published price, 2026-11-27",
  ),
];

/** The same price twice: in force from early on, so old turns still price, and as checked on 2026-11-22. */
function seedPair(model: string, p: Price): PriceRow[] {
  return [
    seedRow(model, p, SEED_EFFECTIVE_FROM, "devd built-in Claude list price"),
    seedRow(model, p, "2026-11-22", "devd built-in Claude list price, checked 2026-11-22"),
  ];
}

function seedRow(model: string, p: Price, effective_from: string, source: string): PriceRow {
  return { provider: "anthropic", model, effective_from, ...p, source };
}

/** The Claude rows of `SEED_PRICES`, by runtime then model, for the eval budget guard. */
export const BUILTIN_PRICES: PriceTable = {
  claude: Object.fromEntries(
    SEED_PRICES.map(({ model, input, cache_read, cache_write, output }) => [
      model,
      { input, cache_read, cache_write, output },
    ]),
  ),
};

/**
 * The price rows of `config`: the built-in rows, with each `usage.prices` row in place of the
 * built-in row of the same runtime and model. A model with no row in either has no price.
 */
export function priceTable(config: Config): PriceTable {
  const own = config.usage?.prices ?? {};
  const out: Record<string, Record<string, Price>> = {};
  for (const runtime of new Set([...Object.keys(BUILTIN_PRICES), ...Object.keys(own)]))
    out[runtime] = { ...BUILTIN_PRICES[runtime], ...own[runtime] };
  return out;
}

/** The one form of a repo path: absolute, `~/` taken as the home folder, normalized, no trailing slash. */
export function normalizeRepoPath(path: string, home: string = homedir()): string {
  if (path.startsWith("~/")) return resolve(join(home, path.slice(2)));
  // A relative path is a config-file error; a value built in code keeps its own base.
  return isAbsolute(path) ? resolve(path) : normalize(path).replace(/(.)\/+$/, "$1");
}

function refineFormerKeys(
  project: string,
  repos: Record<string, { former_keys?: string[] | undefined }>,
  ctx: z.RefinementCtx,
): void {
  const owners = new Map<string, string>();
  for (const [key, repository] of Object.entries(repos))
    for (const former of repository.former_keys ?? []) {
      const owner = owners.get(former);
      const message = Object.hasOwn(repos, former)
        ? `former key ${former} is the current key of a repository`
        : owner !== undefined
          ? `former key ${former} is given to both ${owner} and ${key}`
          : undefined;
      if (message !== undefined)
        ctx.addIssue({ code: "custom", path: ["projects", project, "repos", key], message });
      owners.set(former, key);
    }
}

function refineRepositories(config: Config, ctx: z.RefinementCtx): void {
  const identities = new Map<string, string>();
  for (const [name, project] of Object.entries(config.projects ?? {}))
    identities.set(name, normalizeRepoPath(project.repo));
  for (const [name, project] of Object.entries(config.projects ?? {})) {
    refineFormerKeys(name, project.repos ?? {}, ctx);
    for (const [key, repository] of Object.entries(project.repos ?? {})) {
      const prior = identities.get(key);
      const path = normalizeRepoPath(repository.path);
      if (prior !== undefined && prior !== path)
        ctx.addIssue({
          code: "custom",
          path: ["projects", name, "repos", key],
          message: `repository key ${key} already names a different checkout`,
        });
      identities.set(key, path);
    }
  }
}

/** Release targets in execution order: HQ, then every configured machine. */
export function releaseMachines(config: Config): string[] {
  const workers = Object.keys(config.machines ?? {})
    .filter((alias) => alias !== HQ_MACHINE)
    .sort();
  return [HQ_MACHINE, ...workers];
}

function refineReleaseMachines(config: Config, ctx: z.RefinementCtx): void {
  const targets = config.release?.sync_machines;
  if (targets !== undefined) {
    if (!targets.includes(HQ_MACHINE))
      ctx.addIssue({
        code: "custom",
        path: ["release", "sync_machines"],
        message: "release.sync_machines must include hq",
      });
    for (const alias of targets) {
      if (alias !== HQ_MACHINE && !Object.hasOwn(config.machines ?? {}, alias))
        ctx.addIssue({
          code: "custom",
          path: ["release", "sync_machines"],
          message: `unknown machine: "${alias}"`,
        });
    }
  }
}

function refineReleaseProject(
  config: {
    tick?: { release_project?: string | undefined } | undefined;
    projects?: object | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const release = config.tick?.release_project;
  if (release === undefined || Object.hasOwn(config.projects ?? {}, release)) return;
  ctx.addIssue({
    code: "custom",
    path: ["tick", "release_project"],
    message: `tick.release_project names no configured project: "${release}"`,
  });
}

const DEFAULT_USAGE_LIMIT_PATTERNS: readonly string[] = [
  "usage limit reached",
  "limit reached ∙ resets",
  // Claude prints a straight apostrophe; Codex prints a curly one.
  "You['\u2019]ve hit your .*limit",
];
const DEFAULT_TICK_INTERVAL_SECONDS = 60;
const DEFAULT_BLOCKER_REMINDER_MINUTES = 120;
const DEFAULT_EM_DIGEST_INTERVAL_SECONDS = 3600;
const DEFAULT_COS_DIGEST_INTERVAL_SECONDS = 12 * 3600;
const DEFAULT_OWNER_REMINDER_MINUTES = 30;
const DEFAULT_COS_LOOP_MINUTES = 30;
const DEFAULT_ESCALATE_TO: readonly EscalationLevel[] = ["tl", "em", "owner"];
const DEFAULT_ESCALATE_AFTER_TICKS = 3;
const DEFAULT_CLOSEOUT_MAX_AGE_DAYS = 2;
export const DEFAULT_NOTICES_PER_HOUR = 10;

const DEFAULT_TRIAGE_PROVIDER = BUILT_IN_TRIAGE_PROVIDER;
const DEFAULT_TRIAGE_MODEL = "haiku";
const DEFAULT_TRIAGE_DAILY_CAP = 200;

/** The triage settings of `devd tick`, with the defaults applied. */
export function tickTriage(config: Config): {
  readonly provider: string;
  readonly model: string;
  readonly dailyCap: number;
} {
  const t = config.tick?.triage;
  const ref = t?.model === undefined ? null : resolveModelRef(config, "tick.triage.model", t.model);
  return {
    provider:
      ref !== null && ref.warning === null
        ? ref.provider
        : (t?.provider ?? DEFAULT_TRIAGE_PROVIDER),
    model: ref?.model ?? DEFAULT_TRIAGE_MODEL,
    dailyCap: t?.daily_cap ?? DEFAULT_TRIAGE_DAILY_CAP,
  };
}

/** The levels `devd tick` escalates a flag through, with the defaults applied. */
export function tickEscalation(config: Config): {
  to: readonly EscalationLevel[];
  afterTicks: number;
  noticesPerHour: number;
} {
  return {
    to: config.tick?.escalate_to ?? DEFAULT_ESCALATE_TO,
    afterTicks: config.tick?.escalate_after_ticks ?? DEFAULT_ESCALATE_AFTER_TICKS,
    noticesPerHour: config.tick?.notices_per_hour ?? DEFAULT_NOTICES_PER_HOUR,
  };
}

export const DEFAULT_PUSH_MAX_PER_HOUR = 4;

/** The EM tells to the owner allowed in a rolling hour, default applied. */
export const pushMaxPerHour = (config: Config): number =>
  config.push?.max_per_hour ?? DEFAULT_PUSH_MAX_PER_HOUR;

/** The age (days) above which a landing with no closeout is not flagged, default applied. */
export function tickCloseoutMaxAgeDays(config: Config): number {
  return config.tick?.closeout_max_age_days ?? DEFAULT_CLOSEOUT_MAX_AGE_DAYS;
}

/** The patterns that mark the usage-limit message in a pane, default applied. */
export function tickUsageLimitPatterns(config: Config): readonly string[] {
  return config.tick?.usage_limit_patterns ?? DEFAULT_USAGE_LIMIT_PATTERNS;
}

/** Whether `devd tick` launches the live TL exit matrix after a release; false when unset. */
export const tickMatrix = (config: Config): boolean => config.tick?.matrix === true;

const DEFAULT_STUCK_AFTER_MINUTES = 60;

/** The minutes a stuck milestone waits before `devd tick` flags it, default applied. */
export function tickStuckAfterMinutes(config: Config): number {
  return config.tick?.stuck_after_minutes ?? DEFAULT_STUCK_AFTER_MINUTES;
}

const DEFAULT_SESSION_STUCK_SECONDS = 30 * 60;

/** The seconds a stuck Engineer session must stand still before it counts as idle for the VM stop. */
export function tickSessionStuckSeconds(config: Config): number {
  return config.tick?.session_stuck_seconds ?? DEFAULT_SESSION_STUCK_SECONDS;
}

const DEFAULT_WAITING_WAKE_MIN = 30;

/** The minutes a finished Engineer waits for verify before the EM is woken, default applied. */
export function tickWaitingWakeMin(config: Config): number {
  return config.tick?.waiting_wake_min ?? DEFAULT_WAITING_WAKE_MIN;
}

/** The minutes between the reminders of an open BLOCKED ask, with the default applied. */
export function blockerReminderMinutes(config: Pick<Config, "owner_push">): number {
  return config.owner_push?.blocker_reminder_minutes ?? DEFAULT_BLOCKER_REMINDER_MINUTES;
}

const DEFAULT_STOP_ESCALATE_MINUTES = 240;

/** The minutes a stop may stay unmet, unreadable or held before one blocker names it. */
export function stopEscalateMinutes(config: Pick<Config, "tick">): number {
  return config.tick?.escalate_minutes ?? DEFAULT_STOP_ESCALATE_MINUTES;
}

/** The gap between `devd tick` runs, with the default applied. */
export function tickIntervalSeconds(config: Config): number {
  return config.tick?.interval_seconds ?? DEFAULT_TICK_INTERVAL_SECONDS;
}

const DEFAULT_SYMPTOM_HOURS = 24;

/** The hours after a landing at which the symptom of a fix card is read again. */
export function tickSymptomHours(config: Config): number {
  return config.tick?.symptom_hours ?? DEFAULT_SYMPTOM_HOURS;
}

/** The minutes `devd inbox --wait` waits, with the default applied. 0: no limit. */
export function inboxWaitMinutes(config: Config): number {
  return config.inbox?.wait_minutes ?? 0;
}

const DEFAULT_HOOK_BATCH_MINUTES = 10;

/** The minutes a TL or EM hook holds pending messages, with the default applied. */
export function hookBatchMinutes(config: Config, role: "tl" | "em"): number {
  return config.hook?.batch_minutes?.[role] ?? DEFAULT_HOOK_BATCH_MINUTES;
}

const DEFAULT_ASK_ESCALATE_MINUTES = 30;

/** The minutes an ask to `level` waits before it goes one level up, with the default applied. */
export function askEscalateMinutes(config: Config, level: "tl" | "em" | "lead"): number {
  return config.ask?.escalate_minutes?.[level] ?? DEFAULT_ASK_ESCALATE_MINUTES;
}

/** The settings of the gate-time check, with the defaults applied. */
export type GateCheck = {
  readonly ceilingS: number;
  readonly alertPercent: number;
  readonly growthPercent: number;
  readonly intervalHours: number;
  readonly minVerifies: number;
};

export function gateCheck(config: Config): GateCheck {
  const g = config.gate_check;
  return {
    ceilingS: g?.ceiling_s ?? GATE_CEILING_DEFAULT_S,
    alertPercent: g?.alert_percent ?? 90,
    growthPercent: g?.growth_percent ?? 10,
    intervalHours: g?.interval_hours ?? 24,
    minVerifies: g?.min_verifies ?? 3,
  };
}

/** The owner's quiet hours, each end defaulting alone. */
export function emQuietHours(config: Partial<Config>): { start: string; end: string } {
  return { start: config.em?.quiet_start ?? "22:00", end: config.em?.quiet_end ?? "08:00" };
}

/** The project for the fix cards of the retro: the set key, else `devd` when it is listed. */
export function fixProjectOf(config: Partial<Config>): string | undefined {
  const set = config.retro?.fix_project;
  if (set !== undefined) return set;
  return config.projects !== undefined && "devd" in config.projects ? "devd" : undefined;
}

/** The owner's time zone; UTC only when none is set. */
export function emTimezone(config: Partial<Config>): string {
  return config.em?.timezone ?? "UTC";
}

/**
 * The gap between the EM's digests, with the default applied: 12 hours with the operator split on,
 * else 1 hour.
 */
export function emDigestIntervalSeconds(config: Config, operatorOn?: boolean): number {
  const split = operatorOn ?? config.operator?.enabled === true;
  return (
    config.em?.digest_interval_seconds ??
    (split ? DEFAULT_COS_DIGEST_INTERVAL_SECONDS : DEFAULT_EM_DIGEST_INTERVAL_SECONDS)
  );
}

/** The local time `HH:MM` of the daily digest with the operator split on, default applied. */
export const emDigestAt = (config: Partial<Config>): string => config.em?.digest_at ?? "06:00";

/** The failed passes in a row that hold a tick step, default applied. */
export const tickStepErrorLimit = (config: Partial<Config>): number =>
  config.tick?.step_error_limit ?? 3;

/** The ms between two runs of a held tick step, default applied. */
export const tickStepRetryMs = (config: Partial<Config>): number =>
  (config.tick?.step_retry_minutes ?? 10) * 60_000;

/** The minutes between loops of the chief of staff, with the default applied. */
export function chiefOfStaffLoopMinutes(config: Partial<Config>): number {
  return config.chief_of_staff?.loop_minutes ?? DEFAULT_COS_LOOP_MINUTES;
}

/** The gap between reminders of open owner requests, in minutes, with the default applied. */
export function ownerReminderMinutes(config: Config): number {
  return config.em?.owner_reminder_minutes ?? DEFAULT_OWNER_REMINDER_MINUTES;
}

/** The Claude setting that skips the warning screen of bypass permissions mode. */
export const SKIP_BYPASS_PROMPT = "skipDangerousModePermissionPrompt";

/** What a session's launch sets for its context window; unset means the CLI's own default. */
export type LaunchLimits = {
  codex?: z.infer<typeof CodexContext>;
  contextTokens?: number;
  autocompactPercent?: number;
  /** Tool names to deny by name; unset: the role's default list. */
  deniedTools?: string[];
  /** The user said yes to bypass permissions mode: the session settings skip Claude's warning screen. */
  bypassAccepted?: boolean;
  /** The shown name of the chief of staff session (role em only). */
  chiefName?: string;
};

const LONG_LIVED_LIMITS: LaunchLimits = { contextTokens: 150000, autocompactPercent: 80 };

/** The window and auto-compact percent for `role`, with the defaults applied. */
export function launchLimits(
  config: Pick<Config, "sessions"> &
    Partial<Pick<Config, "chief_of_staff" | "claude_bypass_accepted">>,
  sessionRole: LaunchRole,
): LaunchLimits {
  // The operator is an EM session that talks to no owner: it shares the EM's settings.
  const role = settingsRole(sessionRole);
  const set = config.sessions?.[role];
  const base = role === "engineer" ? {} : LONG_LIVED_LIMITS;
  return {
    ...base,
    ...(config.claude_bypass_accepted === true ? { bypassAccepted: true } : {}),
    ...(sessionRole === "em"
      ? { chiefName: config.chief_of_staff?.display_name ?? DEFAULT_CHIEF_DISPLAY_NAME }
      : {}),
    ...(role === "engineer" && config.sessions?.engineer?.codex !== undefined
      ? { codex: config.sessions.engineer.codex }
      : {}),
    ...(set?.context_tokens === undefined ? {} : { contextTokens: set.context_tokens }),
    ...(set?.autocompact_percent === undefined
      ? {}
      : { autocompactPercent: set.autocompact_percent }),
    ...(set?.denied_tools === undefined ? {} : { deniedTools: [...set.denied_tools] }),
  };
}

const DEFAULT_EFFORT: Partial<Record<EffortRole, EffortLevel>> = {
  em: "medium",
  tl: "medium",
  planner: "medium",
};

/** The effort level for `role`, with the default applied; undefined: the launch sets none. */
export function launchEffort(
  config: Pick<Config, "effort">,
  sessionRole: LaunchRole,
  cardClass?: CardClass | null,
): EffortLevel | undefined {
  const role = settingsRole(sessionRole);
  const set = config.effort?.[role];
  if (typeof set === "string") return set;
  const byClass = role !== "engineer" || cardClass == null ? undefined : set?.[cardClass];
  return byClass ?? set?.default ?? DEFAULT_EFFORT[role];
}

/**
 * The `effort` of a runner: the effort of a launch, with an Engineer's class from the store.
 * A class that cannot be read counts as unknown.
 */
export function launchEffortFor(
  config: Pick<Config, "effort">,
  store: { getCard(id: CardId): { readonly card_class: CardClass | null } | null },
): (
  role: LaunchRole,
  target?: { readonly role: string; readonly card?: string },
) => EffortLevel | undefined {
  return (role, target) => {
    let cls: CardClass | null = null;
    if (role === "engineer" && target?.card !== undefined) {
      try {
        cls = store.getCard(CardId.parse(target.card))?.card_class ?? null;
      } catch {
        cls = null;
      }
    }
    return launchEffort(config, role, cls);
  };
}

/** The model a verifier session runs when the config sets none. */
export const VERIFIER_DEFAULT_MODEL = "claude-sonnet-5-5";
const VERIFIER_MODELS: readonly string[] = [VERIFIER_DEFAULT_MODEL, "claude-haiku-5-5"];

/** Why `model` may not run the verifier, or null when it may (or is unset). */
export function verifierModelRefusal(
  model: string | undefined,
  registry?: RegistryView["model_registry"],
): string | null {
  const entry = verifierEntry({ verifier_model: model, model_registry: registry });
  if (entry !== undefined) {
    if (!entry.model.startsWith("claude-")) return null;
  } else if (model === undefined || VERIFIER_MODELS.includes(model)) return null;
  return `verifier_model "${model}" is not allowed: use ${VERIFIER_MODELS.join(" or ")} (Opus is not allowed for the verifier)`;
}

/** The model of a verifier session: `verifier_model`, else the default. */
type VerifierConfig = Pick<Config, "verifier_model" | "model_registry">;
function verifierEntry(config: VerifierConfig) {
  return config.model_registry?.find(
    (entry) => entry.alias === config.verifier_model && entry.runner === "codex",
  );
}
export function verifierModelOf(config: VerifierConfig): string {
  return verifierEntry(config)?.model ?? config.verifier_model ?? VERIFIER_DEFAULT_MODEL;
}
/** Worker-local interactive runtime settings passed to the session factory. */
export function interactiveRunnerOptions(config: Config) {
  const codex = config.engineer_runners?.codex;
  return {
    ...(codex === undefined
      ? {}
      : { codexHome: codex.home, codexNetworkAccess: codex.network_access === true }),
    // Only a standalone install sandboxes its Engineers; a fleet install starts them as before.
    ...(standaloneInstall(config)
      ? { engineerSandbox: { allowedHosts: config.sessions?.engineer?.allowed_hosts ?? [] } }
      : {}),
  };
}
/** The providers of the default Claude runner: the raw-name provider and the built-in one. */
const DEFAULT_CLAUDE_PROVIDERS: readonly string[] = ["claude", "anthropic"];

/**
 * The launch identity of a registry alias: its runner and billing provider, whatever they are.
 * Selection and tier authorization keep it whole, so two aliases of one model on different
 * providers stay distinct. A raw model name is no alias and has none.
 */
export function launchOfRef(ref: ModelRef | undefined) {
  if (ref === undefined || ref.warning !== null) return undefined;
  return { runner: ref.runner ?? "claude", provider: ref.provider };
}

/** True for the identity a Claude start has always had, which is never sent to a worker. */
export function isLegacyLaunch(launch: { runner: string; provider: string } | undefined): boolean {
  return (
    launch === undefined ||
    (launch.runner === "claude" && DEFAULT_CLAUDE_PROVIDERS.includes(launch.provider))
  );
}

/** The registry model of an alias, or undefined when the config has no such alias. */
export function registryRefOf(
  config: Pick<Config, "model_registry">,
  alias: string,
): ModelRef | undefined {
  const entry = config.model_registry?.find((m) => m.alias === alias);
  return entry === undefined
    ? undefined
    : {
        provider: entry.provider,
        model: entry.model,
        warning: null,
        ...(entry.runner === undefined ? {} : { runner: entry.runner }),
      };
}

/** Why an Engineer may not run on `runner`, or null. Codex is opt-in: it needs `engineer_runners.codex`. */
export function runnerRefusal(
  config: Pick<Config, "engineer_runners">,
  runner: string,
): string | null {
  if (runner === "claude") return null;
  if (runner === "codex")
    return config.engineer_runners?.codex === undefined
      ? "runner codex is disabled: set engineer_runners.codex.home"
      : null;
  return `runner ${runner} is not supported: engineer_runners names claude and codex`;
}

/** The step-up limit a runner sets in `engineer_runners.<runner>.max_escalations`, if any. */
export function runnerEscalationLimit(
  config: Pick<Config, "engineer_runners">,
  runner: EngineerRuntime,
): number | undefined {
  return config.engineer_runners?.[runner]?.max_escalations;
}

export function verifierLaunchOf(config: VerifierConfig) {
  const entry = verifierEntry(config);
  return entry?.runner === undefined
    ? undefined
    : { runner: entry.runner, provider: entry.provider };
}

/** The step-up list when `models.step_up` is not set: cheapest to dearest. */
export const DEFAULT_STEP_UP: readonly string[] = [
  "claude-haiku-5-5",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
];

/** What a model setting resolves to: the provider, the model name and, for a raw name, a warning. */
export type ModelRef = {
  readonly provider: string;
  readonly model: string;
  readonly warning: string | null;
  readonly runner?: EngineerRuntime;
};

/** The parts of a config that resolve a model setting. */
type RegistryView = Pick<Config, "model_registry" | "review_tool" | "tick">;

/** The parts of the config that name models. */
export type ModelView = RegistryView & Pick<Config, "models">;

/** The tool that runs a setting's model today; a raw name resolves to the provider of that tool. */
function toolOfSetting(config: RegistryView, setting: string): string {
  if (setting === "review_model") return reviewToolOf(config);
  if (setting === "tick.triage.model") return config.tick?.triage?.provider ?? "claude";
  return "claude";
}

/**
 * The one function that turns the value of a model setting into a provider and a model name.
 * With a registry the value is an alias. With none it is a raw name: the provider is the one of
 * the tool that runs the setting, and the warning names the setting.
 */
export function resolveModelRef(config: RegistryView, setting: string, value: string): ModelRef {
  const entry = config.model_registry?.find((m) => m.alias === value);
  if (entry !== undefined)
    return {
      provider: entry.provider,
      model: entry.model,
      warning: null,
      ...(entry.runner === undefined ? {} : { runner: entry.runner }),
    };
  return {
    provider: toolOfSetting(config, setting),
    model: value,
    warning:
      config.model_registry === undefined
        ? `${setting} holds the raw model name "${value}"; add it to model_registry and use its alias`
        : `${setting} names "${value}", which is not an alias of model_registry`,
  };
}

/** The model settings of a config: the dotted setting name and its value, in a fixed order. */
export function modelSettings(
  config: Partial<Config>,
): Array<{ readonly path: (string | number)[]; readonly setting: string; readonly value: string }> {
  const out: Array<{ path: (string | number)[]; setting: string; value: string }> = [];
  const add = (path: (string | number)[], value: unknown): void => {
    if (typeof value === "string")
      out.push({ path, setting: path.filter((p) => typeof p === "string").join("."), value });
    else if (Array.isArray(value)) for (const [i, v] of value.entries()) add([...path, i], v);
    else if (typeof value === "object" && value !== null)
      for (const [k, v] of Object.entries(value)) add([...path, k], v);
  };
  add(["models"], config.models);
  add(["tiers"], config.tiers);
  add(["claude_model"], config.claude_model);
  add(["review_model"], config.review_model);
  add(["tick", "triage", "model"], config.tick?.triage?.model);
  return out;
}

/** Refuses a model setting that is not an alias of the registry, when the config has a registry. */
function refineModelAliases(config: Config, ctx: z.RefinementCtx): void {
  const registry = config.model_registry;
  if (registry === undefined) return;
  const aliases = new Set(registry.map((m) => m.alias));
  for (const { path, setting, value } of modelSettings(config)) {
    if (aliases.has(value)) continue;
    ctx.addIssue({
      code: "custom",
      path,
      message: `${setting} names "${value}", which is not an alias of model_registry`,
    });
  }
}

function refineLeadPolicies(config: Config, ctx: z.RefinementCtx): void {
  for (const [lane, project] of Object.entries(config.projects ?? {})) {
    const policy = project.lead_policy;
    if (policy == null) continue;
    const choices: Array<[string[], string]> = [
      [["engineer"], policy.engineer],
      [["verifier"], policy.verifier],
    ];
    for (const [kind, aliases] of Object.entries(policy.reviewers))
      for (const alias of aliases ?? []) choices.push([["reviewers", kind], alias]);
    for (const [parts, alias] of choices) {
      const message = policyModelRefusal(config, alias, parts[0] === "verifier");
      if (message !== null)
        ctx.addIssue({
          code: "custom",
          path: ["projects", lane, "lead_policy", ...parts],
          message,
        });
    }
  }
}

function policyModelRefusal(config: Config, alias: string, verifier: boolean): string | null {
  const ref = registryRefOf(config, alias);
  if (ref === undefined) return `"${alias}" is not an alias in model_registry`;
  const runner = ref.runner ?? "claude";
  const codex = runner === "codex";
  const providerFits = codex
    ? ref.provider === "openai"
    : DEFAULT_CLAUDE_PROVIDERS.includes(ref.provider);
  if (!providerFits) return `"${alias}" does not name a provider supported by the ${runner} runner`;
  const modelFits = codex ? !/^claude-/i.test(ref.model) : !/^(gpt-|o\d|codex)/i.test(ref.model);
  if (!modelFits) return `"${alias}" has a model incompatible with the ${runner} runner`;
  return verifier ? verifierModelRefusal(codex ? alias : ref.model, config.model_registry) : null;
}

/** The output price of a model in any runtime of the price table; null when it has none. */
function outputPriceOf(config: Config, model: string): number | null {
  for (const rows of Object.values(priceTable(config))) {
    const row = rows[model];
    if (row !== undefined) return row.output;
  }
  return null;
}

/**
 * The tier order comes from the price table: for each provider, a higher tier never costs
 * less per output token than a lower one. A model with no price is not compared.
 */
function refineTiers(config: Config, ctx: z.RefinementCtx): void {
  const tiers = config.tiers;
  if (tiers === undefined) return;
  const providers = new Set(TIER_NAMES.flatMap((t) => Object.keys(tiers[t])));
  for (const provider of providers) {
    let prior: { tier: TierName; price: number } | null = null;
    for (const tier of TIER_NAMES) {
      const value = tiers[tier][provider];
      if (value === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["tiers", tier],
          message: `tiers.${tier} names no model for provider ${provider}`,
        });
        continue;
      }
      const price = outputPriceOf(
        config,
        resolveModelRef(config, `tiers.${tier}.${provider}`, value).model,
      );
      if (price === null) continue;
      if (prior !== null && price < prior.price)
        ctx.addIssue({
          code: "custom",
          path: ["tiers", tier, provider],
          message: `tiers.${tier} costs less than tiers.${prior.tier} for provider ${provider}; the price table sets the order`,
        });
      prior = { tier, price };
    }
  }
}

/** One warning for each setting that holds a raw model name instead of an alias. */
export function modelWarnings(config: Config): string[] {
  return modelSettings(config).flatMap((m) => {
    const w = resolveModelRef(config, m.setting, m.value).warning;
    return w === null ? [] : [w];
  });
}

/** The step-up list as resolved models, cheapest to dearest. */
export function stepUpRefs(config: ModelView): readonly ModelRef[] {
  const set = config.models?.step_up;
  if (set === undefined)
    return DEFAULT_STEP_UP.map((model) => ({ provider: "claude", model, warning: null }));
  return set.map((v) => resolveModelRef(config, "models.step_up", v));
}

/** The model one step above `model` in the config's step-up list; null at the end or when it is not listed. */
export function modelAbove(config: Config, model: string): string | null {
  const list = stepUpRefs(config).map((r) => r.model);
  const i = list.indexOf(model);
  return i < 0 ? null : (list[i + 1] ?? null);
}

/** The model one step above `model` in the step-up list of the same runner; null at the end or when it is not listed. */
export function refAbove(
  config: Config,
  model: string,
  runner: EngineerRuntime,
  provider?: string,
): ModelRef | null {
  const list = stepUpRefs(config).filter((r) => (r.runner ?? "claude") === runner);
  const i = list.findIndex(
    (r) => r.model === model && (provider === undefined || r.provider === provider),
  );
  return i < 0 ? null : (list[i + 1] ?? null);
}

/** How many models of one runner the step-up list holds. */
export function stepUpLengthOf(config: Config, runner: EngineerRuntime): number {
  return stepUpRefs(config).filter((r) => (r.runner ?? "claude") === runner).length;
}

/** How many models the step-up list holds. */
export function stepUpLength(config: Config): number {
  return stepUpRefs(config).length;
}

/**
 * The model of the weekly retro: `models.retro`, else the last (dearest) name of
 * `models.step_up` as the config sets it. Undefined with neither; the built-in step-up list
 * does not count, so a retro never starts on a default the owner did not choose.
 */
export function retroModelRef(config: ModelView): ModelRef | undefined {
  const own = config.models?.retro;
  if (own !== undefined) return resolveModelRef(config, "models.retro", own);
  const last = config.models?.step_up?.at(-1);
  return last === undefined ? undefined : resolveModelRef(config, "models.step_up", last);
}

/** The model of every role session, `claude_model`, resolved. */
export function claudeModelRef(config: Config): ModelRef | undefined {
  return config.claude_model === undefined
    ? undefined
    : resolveModelRef(config, "claude_model", config.claude_model);
}

/** The name of the model of every role session; undefined when `claude_model` is not set. */
export function claudeModelOf(config: Config): string | undefined {
  return claudeModelRef(config)?.model;
}

/**
 * The model of one launch: `models.<role>.default` or the
 * string `models.<role>` (not for the operator, which has none), then `claude_model`. An
 * Engineer's start model is `startModel`, which a spawn stores on the session.
 */
export function resolveModelRefOf(config: Config, sessionRole: LaunchRole): ModelRef | undefined {
  const role = settingsRole(sessionRole);
  // The `em` entry sets the chief of staff alone: the operator session runs on `claude_model`.
  const set = sessionRole === "operator" ? undefined : config.models?.[role];
  const value = typeof set === "string" ? set : set?.default;
  return value === undefined
    ? claudeModelRef(config)
    : resolveModelRef(config, `models.${role}${typeof set === "string" ? "" : ".default"}`, value);
}

/** The model name of `resolveModelRefOf`. */
export function resolveModel(config: Config, role: LaunchRole): string | undefined {
  return resolveModelRefOf(config, role)?.model;
}

/**
 * The start model of an Engineer for a card of this type and size: `models.engineer.<type>.<size>`,
 * then `models.engineer.<type>`, then `models.engineer.default`, then `claude_model`.
 */
export function startModelRef(
  config: Config,
  type: CardType,
  size: CardSize,
): ModelRef | undefined {
  const set = config.models?.engineer;
  if (typeof set === "string") return resolveModelRef(config, "models.engineer", set);
  const byType = set?.[type];
  const bySize = typeof byType === "string" ? undefined : byType?.[size];
  if (typeof byType === "string") return resolveModelRef(config, `models.engineer.${type}`, byType);
  if (bySize !== undefined)
    return resolveModelRef(config, `models.engineer.${type}.${size}`, bySize);
  if (set?.default !== undefined)
    return resolveModelRef(config, "models.engineer.default", set.default);
  return claudeModelRef(config);
}

/** The model name of `models.engineer.default`, or of `models.engineer` when it is one name; undefined when unset. */
export function engineerDefaultModel(config: ModelView): string | undefined {
  const set = config.models?.engineer;
  const value = typeof set === "string" ? set : set?.default;
  return value === undefined
    ? undefined
    : resolveModelRef(config, "models.engineer.default", value).model;
}

/**
 * The model an Engineer run may keep from an earlier run: one that `models.step_up`,
 * `models.engineer.default` or any other model setting of the config names. Any other model
 * falls back to `models.engineer.default`.
 * With no default configured the model is kept.
 */
export function allowedLaunchModel(config: Partial<Config>, model: string): string {
  const fallback = engineerDefaultModel(config);
  if (fallback === undefined) return model;
  const allowed = new Set([
    fallback,
    ...stepUpRefs(config).map((r) => r.model),
    ...modelSet(config),
    verifierModelOf(config),
  ]);
  return allowed.has(model) ? model : fallback;
}

/** The model name of `startModelRef`. */
export function startModel(config: Config, type: CardType, size: CardSize): string | undefined {
  return startModelRef(config, type, size)?.model;
}

/** The model every review runs, `review_model`, resolved; null when it is not set. */
export function reviewModelRef(
  config: RegistryView & Pick<Config, "review_model">,
): ModelRef | null {
  return config.review_model === undefined
    ? null
    : resolveModelRef(config, "review_model", config.review_model);
}

/** The tools a spawn may add to an Engineer; empty when the config names none. */
export function extraToolsOf(config: Config): string[] {
  return [...(config.sessions?.engineer?.extra_tools ?? [])];
}

/** Every model name the config sets, resolved: each `models` entry of any role and class, and `claude_model`. */
export function modelSet(config: Partial<Config>): string[] {
  const names = modelSettings(config).map((m) => resolveModelRef(config, m.setting, m.value).model);
  return [...new Set(names)];
}

/**
 * The `modelFor` of a runner: the model of a launch, with an Engineer's type and size from the store.
 * A runner can outlive the store it was built with; a card text that cannot be read then counts
 * as unknown, and the role's own model applies. A model the spawn chose wins.
 */
export function launchModel(
  config: Config,
  store: {
    latestCardText?(id: string): { readonly title: string; readonly description: string } | null;
  },
  fallback: string,
): (target: {
  readonly role: LaunchRole;
  readonly card?: string;
  readonly model?: string;
}) => string {
  const tabled = (card: string): string | null => {
    try {
      const text = store.latestCardText?.(card);
      if (text === null || text === undefined) return null;
      return (
        startModel(
          config,
          cardTypeOf(text.title, text.description),
          cardSizeOf(text.description),
        ) ?? null
      );
    } catch {
      return null;
    }
  };
  return (target) =>
    target.model ??
    (target.role === "engineer" && target.card !== undefined ? tabled(target.card) : null) ??
    resolveModel(config, target.role) ??
    fallback;
}

export type ResumeRate = { minGapMinutes: number; perHour: number };

const DEFAULT_RESUME_RATE: ResumeRate = { minGapMinutes: 5, perHour: 6 };

/** The automatic-resume rate cap of a TL or EM, with the default applied. */
export function resumeRate(config: Config, sessionRole: "em" | "operator" | "tl"): ResumeRate {
  const role = sessionRole === "operator" ? "em" : sessionRole;
  const set = config.sessions?.[role]?.resume_rate;
  return set === undefined
    ? DEFAULT_RESUME_RATE
    : { minGapMinutes: set.min_gap_minutes, perHour: set.per_hour };
}

export type ConfigError =
  | { readonly kind: "missing"; readonly path: string }
  | { readonly kind: "unreadable"; readonly path: string; readonly detail: string }
  | { readonly kind: "not-json"; readonly path: string; readonly detail: string }
  | {
      readonly kind: "invalid";
      readonly path: string;
      readonly problems: readonly ConfigProblem[];
    };

type ConfigProblem = { readonly key: string; readonly message: string };

export function describeConfigError(error: ConfigError): string {
  switch (error.kind) {
    case "missing":
      return `${error.path}: cannot read: the file does not exist`;
    case "unreadable":
      return `${error.path}: cannot read: ${error.detail}`;
    case "not-json":
      return `${error.path}: not valid JSON: ${error.detail}`;
    case "invalid":
      return error.problems.map((p) => `${error.path}: ${p.key}: ${p.message}`).join("\n");
    default:
      return assertNever(error);
  }
}

/** An explicit state directory lets a local trial keep the host login and user home. */
export function devdHome(env: Readonly<Record<string, string | undefined>>): string {
  const override = env.DEVD_HOME;
  if (override !== undefined && isAbsolute(override)) return override;
  return join(env.HOME ?? homedir(), ".devd");
}

function keyPath(path: readonly PropertyKey[]): string {
  return path.map(String).join(".");
}

/**
 * The problems of one issue. A union issue holds the issues of each branch; the branch that
 * reached into the value (a deeper path, an unknown key) names the key, so its issues are
 * kept and a branch that only said "wrong type" is dropped.
 */
function issueProblems(issue: z.core.$ZodIssue, parent: PropertyKey[]): ConfigProblem[] {
  const path = [...parent, ...issue.path];
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => ({ key: keyPath([...path, key]), message: "unknown key" }));
  }
  if (issue.code === "invalid_union") {
    const deeper = issue.errors
      .flat()
      .filter((inner) => inner.code !== "invalid_type" || inner.path.length > 0);
    if (deeper.length > 0) return deeper.flatMap((inner) => issueProblems(inner, path));
  }
  return [{ key: keyPath(path) || "(root)", message: issue.message }];
}

function problemsOf(error: z.ZodError): ConfigProblem[] {
  return error.issues.flatMap((issue) => issueProblems(issue, []));
}

/** Reads and parses a JSON config file. `missing` is the result when the file does not exist. */
function loadJson<S extends z.ZodType>(
  path: string,
  schema: S,
  missing: Result<z.output<S>, ConfigError>,
): Result<z.output<S>, ConfigError> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return missing;
    return err({ kind: "unreadable", path, detail: e instanceof Error ? e.message : String(e) });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return err({ kind: "not-json", path, detail: e instanceof Error ? e.message : String(e) });
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return err({ kind: "invalid", path, problems: problemsOf(parsed.error) });
  return ok(parsed.data);
}

/** Checks a config read from JSON with the schema `loadConfig` uses. `path` names it in errors. */
export function validateConfig(path: string, json: unknown): Result<Config, ConfigError> {
  const parsed = Config.safeParse(json);
  if (!parsed.success) return err({ kind: "invalid", path, problems: problemsOf(parsed.error) });
  const unsafe = [...relativeRepoPaths(parsed.data), ...unsafeWritablePaths(path, parsed.data)];
  return unsafe.length > 0 ? err({ kind: "invalid", path, problems: unsafe }) : ok(parsed.data);
}

/** A `repo` or `repos.<key>.path` written to a config file is absolute or `~/`: one form for `normalizeRepoPath`. */
function relativeRepoPaths(config: Config): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  const check = (key: string, value: string) => {
    if (!isAbsolute(value) && !value.startsWith("~/"))
      problems.push({ key, message: "expected an absolute or ~/ path" });
  };
  for (const [name, project] of Object.entries(config.projects ?? {})) {
    check(`projects.${name}.repo`, project.repo);
    for (const [key, r] of Object.entries(project.repos ?? {}))
      check(`projects.${name}.repos.${key}.path`, r.path);
  }
  return problems;
}

/** True when `path` is `base`, or a parent or a child of it. */
function overlaps(path: string, base: string): boolean {
  const down = relative(base, path);
  const up = relative(path, base);
  const within = (rel: string) => rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
  return within(down) || within(up);
}

/**
 * The `engineer_writable` entries that are a parent of, equal to, or under a place an Engineer
 * may never write: the devd home (the folder of the config file, and the usual `~/.devd`), the
 * worktrees root `<repo>/.devd/worktrees` of every repo of every project and machine, and
 * `~/.ssh` of the user the config sits under and of the user devd runs as.
 */
export function unsafeWritablePaths(configPath: string, config: Config): ConfigProblem[] {
  const home = dirname(resolve(configPath));
  const guarded = [
    home,
    join(dirname(home), ".ssh"),
    join(homedir(), ".devd"),
    join(homedir(), ".ssh"),
  ];
  const repos: string[] = [];
  for (const project of Object.values(config.projects ?? {}))
    repos.push(project.repo, ...Object.values(project.repos ?? {}).map((r) => r.path));
  for (const machine of Object.values(config.machines ?? {}))
    for (const clones of Object.values(machine.repos ?? {})) repos.push(...clones);
  const roots = repos.map((r) => join(resolve(r), ".devd", "worktrees"));
  const problems: ConfigProblem[] = [];
  for (const [name, project] of Object.entries(config.projects ?? {}))
    (project.engineer_writable ?? []).forEach((path, i) => {
      const hit = [...guarded, ...roots].find((base) => overlaps(resolve(path), base));
      if (hit !== undefined)
        problems.push({
          key: `projects.${name}.engineer_writable.${i}`,
          message: `${path} is a parent of, equal to, or under ${hit}, which an Engineer may never write`,
        });
    });
  return problems;
}

/**
 * The extra paths an Engineer session of `project` may write. Only an Engineer of a configured
 * project gets any: every other role, and an Engineer of another project, gets none.
 */
export function engineerWritablePaths(
  config: Config,
  role: string,
  project: string | undefined,
): readonly string[] {
  if (role !== "engineer" || project === undefined) return [];
  return config.projects?.[project]?.engineer_writable ?? [];
}

/** The default share of memory available under which HQ tells the owner, in percent. */
export const DEFAULT_MEMORY_LOW_PERCENT = 10;

/** Parses the config file. A missing file is an empty config. `memory_low_percent` is always set. */
export function loadConfig(path: string): Result<Config, ConfigError> {
  const loaded = loadJson(path, Config, ok({}));
  if (!loaded.ok) return loaded;
  const unsafe = unsafeWritablePaths(path, loaded.value);
  if (unsafe.length > 0) return err({ kind: "invalid", path, problems: unsafe });
  return ok({
    ...loaded.value,
    memory_low_percent: loaded.value.memory_low_percent ?? DEFAULT_MEMORY_LOW_PERCENT,
  });
}

/** The default days HQ keeps owner prompt text. */
export const DEFAULT_OWNER_PROMPT_RETENTION_DAYS = 90;

/**
 * The owner prompt policy in `<home>/config.json`, read fresh on each call. A missing file
 * or key gives the defaults (capture on, 90 days). A config that cannot be read gives
 * capture off: text is never stored on a guess.
 */
export function readOwnerPromptPolicy(home: string): OwnerPromptPolicy {
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return { capture: false, retention_days: 0 };
  return {
    capture: config.value.owner_prompt_capture ?? true,
    retention_days: config.value.owner_prompt_retention_days ?? DEFAULT_OWNER_PROMPT_RETENTION_DAYS,
  };
}

/** A relative path inside a repo: never absolute, never out through `..`. */
export const RepoPath = z
  .string()
  .min(1)
  .refine(
    (p) => !isAbsolute(p) && !posix.normalize(p).split("/").includes(".."),
    "a path relative to the repo root, without ..",
  );

/** A command as an argument vector: the executable, then its arguments. No shell. */
export const Command = z.tuple([z.string().min(1)], z.string());
export type Command = z.infer<typeof Command>;

/** An origin only: http or https, no credentials, path, query or fragment. Stored as the origin. */
const Origin = z
  .string()
  .refine((text) => {
    // Checked on the text as given: URL parsing folds `/app/..` into `/`.
    if (!/^https?:\/\/[^/\\?#]*\/?$/i.test(text)) return false;
    try {
      const url = new URL(text);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.username === "" &&
        url.password === "" &&
        url.pathname === "/"
      );
    } catch {
      return false;
    }
  }, "an http or https origin: no credentials, path, query or fragment")
  .transform((text) => new URL(text).origin);

/** A glob of a surface: repo-relative, non-empty, no leading `/`, no `..`. */
const SurfaceGlob = z
  .string()
  .min(1)
  .refine((g) => !g.startsWith("/") && !g.includes(".."), "a repo-relative glob without ..");

/** A second deploy surface of a web environment: its own version page and the files it serves. */
const Surface = z.strictObject({
  name: z.string().min(1),
  base_url: Origin,
  /** Path of a page whose body holds the deployed commit. */
  version_path: z.string().regex(/^\/[^?#]*$/, "a path that starts with / and has no ? or #"),
  /** The repo files that this surface deploys. */
  paths: z.array(SurfaceGlob).min(1),
});
export type Surface = z.infer<typeof Surface>;

/** The running environment `devd pmv` checks post-deploy criteria against. */
const WebEnvironment = z
  .strictObject({
    name: z.string().min(1),
    base_url: Origin,
    /** Path of a page whose body holds the deployed commit. */
    version_path: z
      .string()
      .regex(/^\/[^?#]*$/, "a path that starts with / and has no ? or #")
      .optional(),
    /** True when the environment has no deployed version page; its verifier then starts at once. */
    no_version_page: z.literal(true).optional(),
    /** Other deploy surfaces; a landing waits for each one that holds a file it changed. */
    surfaces: z.array(Surface).min(1).optional(),
  })
  .refine((env) => env.no_version_page === undefined || env.version_path === undefined, {
    message: "no_version_page and version_path exclude each other: set only one",
    path: ["no_version_page", "version_path"],
  })
  .refine(
    (env) => {
      const names = (env.surfaces ?? []).map((s) => s.name);
      return new Set([...names, env.name]).size === names.length + 1;
    },
    {
      message: "surface names are unique and differ from the environment name",
      path: ["surfaces"],
    },
  );

/** The devd installed on this host. */
const InstalledEnvironment = z.strictObject({
  name: z.string().min(1),
  installed: z.literal(true),
});
const PmvEnvironment = z.union([WebEnvironment, InstalledEnvironment]);
export type PmvEnvironment = z.infer<typeof PmvEnvironment>;
export type InstalledEnvironment = z.infer<typeof InstalledEnvironment>;

/** True for the devd installed on this host, false for a web origin. */
export function isInstalledEnvironment(env: PmvEnvironment): env is InstalledEnvironment {
  return "installed" in env;
}

/** The URL of the environment's version page, or null when it names none. */
export function versionUrl(env: PmvEnvironment | Surface): string | null {
  if ("installed" in env) return null;
  return env.version_path === undefined ? null : env.base_url + env.version_path;
}

/** One machine class of the test gate: limits in seconds, for hosts with up to `max_cores` cores. */
const GateClass = z.strictObject({
  /** Omitted on the one catch-all class. */
  max_cores: z.number().int().positive().optional(),
  unit_s: z.number().int().positive(),
  integration_s: z.number().int().positive(),
  /** The soft warning level of the whole gate. Default 400. */
  total_s: z.number().int().positive().optional(),
  /** The hard stop of the whole gate. Default 600. */
  ceiling_s: z.number().int().positive().optional(),
});

const GATE_TOTAL_DEFAULT_S = 400;
const GATE_CEILING_DEFAULT_S = 600;

function refineGate(classes: readonly z.infer<typeof GateClass>[], ctx: z.RefinementCtx): void {
  const seen = new Set<number>();
  let catchAll = false;
  classes.forEach((c, i) => {
    const total = c.total_s ?? GATE_TOTAL_DEFAULT_S;
    if (c.unit_s + c.integration_s > total)
      ctx.addIssue({
        code: "custom",
        path: [i, "total_s"],
        message: "unit_s + integration_s must not pass total_s",
      });
    if (total > (c.ceiling_s ?? GATE_CEILING_DEFAULT_S))
      ctx.addIssue({
        code: "custom",
        path: [i, "ceiling_s"],
        message: "total_s must not pass ceiling_s",
      });
    if (c.max_cores === undefined) {
      if (catchAll)
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: "only one class may omit max_cores",
        });
      catchAll = true;
    } else {
      if (seen.has(c.max_cores))
        ctx.addIssue({
          code: "custom",
          path: [i, "max_cores"],
          message: `max_cores ${c.max_cores} is used by more than one class`,
        });
      seen.add(c.max_cores);
    }
  });
}

/** How a release happens in a repo. */
export const ReleaseMode = z.enum(["auto", "merge", "ask"]);
export type ReleaseMode = z.infer<typeof ReleaseMode>;

/** Who may decide a release or a merge to the default branch: the owner, or the EM alone. */
export const ReleaseAuthority = z.enum(["owner", "em"]);
export type ReleaseAuthority = z.infer<typeof ReleaseAuthority>;

/** What `devd verify` may skip after a clean rebase. See `planAfterCleanRebase`. */
export const AfterCleanRebase = z.strictObject({
  review: z.enum(["run", "skip-if-same-patch"]).default("run"),
  tests: z.enum(["run", "skip"]).default("run"),
  lint: z.literal("run").default("run"),
  fix_check: z.literal("run").default("run"),
});
export type AfterCleanRebase = z.infer<typeof AfterCleanRebase>;

/**
 * A repo's own config, `<repo>/.devd/config.json`, kept out of git. It holds the
 * repo's lint and test commands, where a test run writes its JUnit report, and how
 * `devd ship` lands a card.
 */
export const RepoConfig = z
  .strictObject({
    lint: Command,
    /** Required unless `build_only` is set. */
    test: Command.optional(),
    /**
     * Build-only mode: `devd verify` runs lint, then this command, and no tests. It wins over
     * `test`. A repo with no tests opts in with it.
     */
    build_only: Command.optional(),
    /**
     * Prepares a new card worktree before its session starts (installs dependencies). Default:
     * `bun install --frozen-lockfile` when the worktree holds a `bun.lock`, else no step.
     */
    setup: Command.optional(),
    /** Relative to the directory a test command runs in, so each run has its own report. */
    test_report: RepoPath.optional(),
    default_branch: z.string().min(1).default("main"),
    /** Cap for each lint, test or fix-check command. */
    command_timeout_ms: z
      .number()
      .int()
      .positive()
      .default(30 * 60_000),
    /** How `devd ship` lands a card: through a PR, or by a push to the default branch. */
    ship_mode: z.enum(["pr", "direct"]).default("pr"),
    /** CI checks that must all succeed on the PR head before a merge. Empty: no wait. */
    ship_checks: z.array(z.string().min(1)).default([]),
    /** How `devd verify` runs the test command. */
    verify: z
      .strictObject({
        /** Worker-local, project-specific Bun cache provisioned by the operator. */
        codex_bun_cache: z.string().min(1).optional(),
        /** Run the Bun dependency audit on submitted manifest data outside the verifier sandbox. */
        bun_audit: z
          .object({
            ignore: z
              .array(z.string().regex(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i))
              .default([]),
          })
          .strict()
          .optional(),
        /**
         * Cap on concurrent tests in the test command, a positive integer. The environment
         * variable DEVD_TEST_RUN_JOBS wins. Unset: the runner's own default.
         */
        test_jobs: z.number().int().positive().optional(),
        /**
         * The command for the targeted tests that run before the code review: whitespace-separated
         * tokens, one of them the standalone token `{files}`, replaced by the test paths.
         */
        targeted_cmd: z.string().min(1).optional(),
        /**
         * The fix-check command for a check file that declares none: whitespace-separated
         * tokens, one of them the standalone token `{files}`, replaced by the check file's
         * `fix_check.test_files`. It must write the JUnit report at `test_report`.
         */
        fix_check_cmd: z
          .string()
          .refine((cmd) => cmd.split(/\s+/).includes("{files}"), {
            error: "must hold the standalone token {files}",
          })
          .optional(),
        /**
         * The command that prints the test files the changed files affect, one per line, or the
         * one line `ALL` when it cannot tell: whitespace-separated tokens, one of them the
         * standalone token `{files}`, replaced by the changed files. Stage 1 runs those tests.
         * It needs `targeted_cmd` and `test_globs`.
         */
        affected_cmd: z
          .string()
          .refine((cmd) => cmd.split(/\s+/).includes("{files}"), {
            error: "must hold the standalone token {files}",
          })
          .optional(),
        /**
         * After a verify fails in a step that ran tests (full tests, targeted tests, e2e, or a
         * pre-push hook that started), the next verify of the card is refused until a cause is
         * recorded, on any tree. A timed-out command gets SIGINT before SIGKILL. On unless
         * false; a repo sets false only to roll back.
         */
        cause_after_any_test_failure: z.boolean().optional(),
        /** The command for the end-to-end tests that run after the code review. */
        e2e_cmd: z.string().min(1).optional(),
        /** Globs of the repo paths that are test files; a targeted test must match one. */
        test_globs: z.array(z.string().min(1)).optional(),
        /**
         * Limits of the test gate (scripts/test-run.sh) by machine class. The class with the
         * smallest `max_cores` that fits the host is used; the class without `max_cores`
         * fits any host. Unset: the gate's built-in limits.
         */
        gate: z.array(GateClass).min(1).superRefine(refineGate).optional(),
        /**
         * What a clean rebase (no conflict) may skip because it repeats the last result. Lint
         * and the fix check always run. Default: everything runs. The human decides per repo
         * whether `tests: "skip"` is safe, for example when CI is a required check.
         */
        after_clean_rebase: AfterCleanRebase.default({
          review: "run",
          tests: "run",
          lint: "run",
          fix_check: "run",
        }),
      })
      .optional(),
    /** A named, running environment for `devd pmv` to check post-deploy criteria against. */
    pmv_environment: PmvEnvironment.optional(),
    /** How a release happens in this repo; the TL follows it. */
    release: z
      .strictObject({
        /**
         * `auto`: the TL cuts the release itself. `merge`: merging to the default branch deploys,
         * so there is no release step. `ask`: the TL asks the owner first.
         */
        mode: ReleaseMode.default("ask"),
        /** `owner`: the EM asks the owner first. `em`: the EM decides alone. */
        authority: ReleaseAuthority.default("owner"),
        /**
         * The staging deploy command. Unset means no staging deploy. In mode `auto` or
         * `merge` the HQ tick runs it for each landed head commit; in mode `ask` the session
         * runs it after the merge.
         */
        staging_command: z.array(z.string()).nonempty().optional(),
        /**
         * Adds a start condition to the staging run: the head commit also runs once this many
         * commits follow the last commit with a deploy result, or when a landed card waits on a
         * deploy. Default 3.
         */
        after_commits: z.number().int().positive().default(3),
      })
      .default({ mode: "ask", authority: "owner", after_commits: 3 }),
    /**
     * Capabilities that a verifier criterion may name in its `tools:` line. The check is a
     * command that exits 0 on a machine that has it.
     */
    capabilities: z
      .record(z.string().regex(/^[a-z][a-z0-9-]*$/), z.strictObject({ check: z.string().min(1) }))
      .optional(),
  })
  .refine(
    (c) => c.build_only !== undefined || (c.test !== undefined && c.test_report !== undefined),
    { message: "repo config needs build_only, or both test and test_report" },
  );
export type RepoConfig = z.infer<typeof RepoConfig>;
/**
 * What `devd repo add` gates: setup and lint, then the test command with its report path, or,
 * for a build-only repo, the build command.
 */
export type GateConfig = Pick<RepoConfig, "lint" | "setup" | "command_timeout_ms"> & {
  readonly test?: NonNullable<RepoConfig["test"]>;
  readonly test_report?: string;
  readonly build_only?: RepoConfig["build_only"];
};
export type GateClass = z.infer<typeof GateClass>;

/**
 * The command that installs a worktree's dependencies: the config's `setup`, else
 * bun install when the worktree holds a bun.lock, else none.
 */
export function setupCommandOf(
  config: Pick<RepoConfig, "setup">,
  worktree: string,
): Command | null {
  if (config.setup !== undefined) return config.setup;
  return existsSync(join(worktree, "bun.lock")) ? ["bun", "install", "--frozen-lockfile"] : null;
}

/**
 * Where a worktree's repo config is. The config is kept out of git. A card worktree never
 * reads a copy of its own, since its session can write one: it reads the primary checkout's
 * file, also when that file does not exist. The primary checkout is found from the layout
 * `<clone>/.devd/worktrees/<name>` first, else from git's common directory
 * (`<primary>/.git`). A checkout that is its own primary reads its own file.
 */
export function repoConfigLocation(
  root: string,
  commonDir: string,
): {
  path: string;
  owner: string | null;
  attempted: string[];
} {
  const own = join(root, ".devd", "config.json");
  const layout = resolve(root, "..", "..", "..");
  const fromLayout = join(layout, ".devd", "worktrees", basename(root)) === root ? layout : null;
  const owner = fromLayout ?? (basename(commonDir) === ".git" ? dirname(commonDir) : null);
  if (owner === null || owner === root) return { path: own, owner, attempted: [own] };
  const primary = join(owner, ".devd", "config.json");
  return { path: primary, owner, attempted: [primary] };
}

export function repoConfigPath(root: string, commonDir: string): string {
  return repoConfigLocation(root, commonDir).path;
}

/** The targeted-test keys a Bun repo gets when it sets none. */
export const DEFAULT_TARGETED_CMD = "bun test {files}";
export const DEFAULT_TEST_GLOBS: readonly string[] = ["test/**/*.test.ts"];

/** True when the package.json of the repo at `root` has a `scripts.test` that runs `bun test`. */
export function hasBunTestScript(root: string): boolean {
  try {
    const pkg: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const scripts: unknown =
      typeof pkg === "object" && pkg !== null ? Reflect.get(pkg, "scripts") : null;
    const script: unknown =
      typeof scripts === "object" && scripts !== null ? Reflect.get(scripts, "test") : null;
    return typeof script === "string" && script.includes("bun test");
  } catch {
    return false;
  }
}

/** The targeted keys of a Bun repo, without a check that a test file exists. */
export function bunTargetedKeys(): { targeted_cmd: string; test_globs: string[] } {
  return { targeted_cmd: DEFAULT_TARGETED_CMD, test_globs: [...DEFAULT_TEST_GLOBS] };
}

/**
 * The default targeted keys of the repo at `root`, or null when it does not qualify: its
 * package.json `scripts.test` holds `bun test` and a `.test.ts` file sits under `test/`.
 */
export function detectTargetedDefaults(
  root: string,
): { targeted_cmd: string; test_globs: string[] } | null {
  if (!hasBunTestScript(root)) return null;
  const glob = new Bun.Glob(DEFAULT_TEST_GLOBS[0] ?? "");
  for (const _ of glob.scanSync({ cwd: root, onlyFiles: true })) return bunTargetedKeys();
  return null;
}

/**
 * Parses a repo config. Unlike the machine config, a missing file is an error. With `root`,
 * a config that sets neither targeted key gets the defaults of a qualifying repo.
 */
export function loadRepoConfig(path: string, root?: string): Result<RepoConfig, ConfigError> {
  const loaded = loadJson(path, RepoConfig, err({ kind: "missing", path }));
  if (!loaded.ok) return loaded;
  const withDefaults = (): RepoConfig => {
    const verify = loaded.value.verify;
    if (root === undefined) return loaded.value;
    if (verify?.targeted_cmd !== undefined || verify?.test_globs !== undefined) return loaded.value;
    const found = detectTargetedDefaults(root);
    if (found === null) return loaded.value;
    const base = verify ?? RepoConfig.shape.verify.unwrap().parse({});
    return { ...loaded.value, verify: { ...base, ...found } };
  };
  const config = withDefaults();
  const v = config.verify;
  if (
    v?.affected_cmd !== undefined &&
    (v.targeted_cmd === undefined || v.test_globs === undefined)
  ) {
    return err({
      kind: "invalid",
      path,
      problems: [
        {
          key: "verify.affected_cmd",
          message: "verify.affected_cmd needs verify.targeted_cmd and verify.test_globs",
        },
      ],
    });
  }
  return ok(config);
}

/** The garbage-collection settings of the cleanup, each with its default (1 day, archive, 14 days). */
export function cleanupGcOf(cleanup: NonNullable<Config["cleanup"]> | undefined): {
  retention_days: number;
  transcripts: "archive" | "delete";
  transcript_archive_days: number;
} {
  return {
    retention_days: cleanup?.retention_days ?? 1,
    transcripts: cleanup?.transcripts ?? "archive",
    transcript_archive_days: cleanup?.transcript_archive_days ?? 14,
  };
}

/** The review tool of a config: `claude` unless the config names one. */
export function reviewToolOf(config: Pick<Config, "review_tool">): ReviewTool {
  return config.review_tool ?? "claude";
}

/** True when the config pins no reviewer and is a one-machine install. */
export function reviewUnset(
  config: Pick<Config, "machines" | "hq" | "reviewers" | "review_tool" | "review_model">,
): boolean {
  return (
    config.machines === undefined &&
    config.hq === undefined &&
    config.reviewers === undefined &&
    config.review_tool === undefined &&
    config.review_model === undefined
  );
}

/**
 * The reviewers of a kind, first to last. `reviewers` wins over the old `review_tool` and
 * `review_model`, which alone make a one-item `default` list. A kind with no list uses `default`.
 * A list whose reviewers all use one tool gets the other tool last, with no model, as a backup
 * for a quota stop; a list of both tools is as written.
 */
export function reviewersOf(
  config: Pick<Config, "review_tool" | "review_model" | "reviewers" | "model_registry" | "tick">,
  kind: ReviewKind,
): readonly ReviewerSlot[] {
  const own = config.reviewers?.[kind] ?? config.reviewers?.default;
  const slots: ReviewerSlot[] =
    own !== undefined
      ? own.map((r) => ({ tool: r.tool, model: r.model ?? null }))
      : config.reviewers !== undefined
        ? [{ tool: "claude", model: null }]
        : [{ tool: reviewToolOf(config), model: reviewModelRef(config)?.model ?? null }];
  const [first] = slots;
  if (first === undefined || slots.some((s) => s.tool !== first.tool)) return slots;
  return [...slots, { tool: first.tool === "codex" ? "claude" : "codex", model: null }];
}

/** Every project's `engineer_writable` paths, which no session but that project's Engineer may write. */
export function reservedWritablePaths(config: Config): string[] {
  return Object.values(config.projects ?? {}).flatMap((p) => p.engineer_writable ?? []);
}

/** Whether a state name ends a card on a connection: its done or canceled name. */
export function closedStatesOf(
  config: Pick<Config, "connections">,
): (connection: string, state: string) => boolean {
  return (connection, state) => {
    const states = config.connections?.[connection]?.states;
    return state === (states?.done ?? "Done") || state === (states?.canceled ?? "Canceled");
  };
}

/** True unless the repo config sets `verify.cause_after_any_test_failure` to false. */
export function causeAfterAnyTestFailure(config: Pick<RepoConfig, "verify">): boolean {
  return config.verify?.cause_after_any_test_failure !== false;
}

/** True when the project turned on the pre-launch check for every card text and every start path. */
export const preflightAllPaths = (config: Config, project: string | null): boolean =>
  project !== null && config.projects?.[project]?.tick?.preflight_all_paths === true;

/** The name of the test kit the project uses, or null. */
export const kitOf = (config: Config, project: string | null): string | null =>
  (project === null ? undefined : config.projects?.[project]?.kit) ?? null;

export { chiefAlone, standaloneInstall, standInAddresses } from "./stand-in.ts";

/** True when the tick starts this project's ready cards with no live TL: the project's value, else the global one. */
export const startWithoutTl = (config: Config, project: string): boolean =>
  config.projects?.[project]?.tick?.start_without_tl ?? config.tick?.start_without_tl ?? false;
