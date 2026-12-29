import { mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { describeCriteriaError, readCriteria } from "../core/card-criteria.ts";
import { addsStoreMigration, describeDecidedError, parseDecided } from "../core/card-sections.ts";
import {
  type Config,
  claudeModelOf,
  describeConfigError,
  devdHome,
  extraToolsOf,
  HQ_MACHINE,
  interactiveRunnerOptions,
  isLegacyLaunch,
  kitOf,
  launchEffortFor,
  launchLimits,
  launchModel,
  launchOfRef,
  loadConfig,
  modelSet,
  preflightAllPaths,
  registryRefOf,
  retroModelRef,
  runnerRefusal,
  startWithoutTl,
  TierName,
  verifierLaunchOf,
  verifierModelOf,
} from "../core/config.ts";
import { CardRef, cardRef, trackerIdOf } from "../core/ids.ts";
import { issueAllowlistConfigured } from "../core/issue-allowlist.ts";
import { kitPath } from "../core/kit.ts";
import { issueLeadPolicy, policyGoverns, savedLeadPolicy } from "../core/lead-policy.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import {
  type CardRepoSources,
  landedVerifierRepoKeys,
  projectRepositories,
  repoLines,
  repositoryKeyForPath,
  resolveCardRepos,
  selectRepository,
  verifierRepository,
} from "../core/repositories.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import { isEmRole, mayActAs } from "../core/role-rank.ts";
import {
  evidenceMembershipRefusal,
  matchingTrackerProjects,
  projectEvidence,
  requiresCardEvidenceMembership,
  requiresEvidenceMembership,
} from "../core/spec-evidence.ts";
import { describeStoreError, type NewestLanding, Store } from "../core/store.ts";
import { tierAllowed } from "../core/tiers.ts";
import { metadataSecretReader } from "../core/verifier-secrets.ts";
import { VERSION } from "../core/version.ts";
import { recordOverride } from "../flow/accept.ts";
import { outsideReason } from "../flow/acceptance.ts";
import { syncProjectKeys } from "../machines/config-sync.ts";
import { ensureRunning } from "../machines/ensure.ts";
import { providerFor } from "../machines/provider.ts";
import { syncMachineLocked } from "../machines/sync.ts";
import { callerOf, isOperator } from "../messages/address.ts";
import { machineTransport, type Transport } from "../remote/transport.ts";
import { workerClient } from "../remote/worker.ts";
import { ensureWorkerProject } from "../remote/worker-project.ts";
import {
  ADMISSION_NO_BLOCKER,
  admissionRefusalOf,
  admitRefusal,
  projectStopRefusal,
} from "../sessions/admit.ts";
import { automaticFill } from "../sessions/automatic-admission.ts";
import {
  BRIEF_FILE_THRESHOLD,
  briefMessage,
  fullCardText,
  writeBriefFile,
} from "../sessions/brief.ts";
import { codexConfigRefusal } from "../sessions/codex/launch.ts";
import { tlStoppedByPerson } from "../sessions/lifecycle.ts";
import { codexConfigured, type MachineDeps } from "../sessions/machine.ts";
import { isHqVerifier } from "../sessions/place.ts";
import { preflight, projectFailuresWithSetup, toolChecks } from "../sessions/preflight.ts";
import { currentProbe } from "../sessions/ref.ts";
import { type EngineerLaunch, type SessionTarget, topicSlug } from "../sessions/runner.ts";
import { createSlotLedger } from "../sessions/slots.ts";
import {
  describeSpawnError,
  migrationCandidates,
  newestEngineerProject,
  type SpawnDeps,
  spawnSession,
} from "../sessions/spawn.ts";
import { ledgerCapOf, standaloneLimits } from "../sessions/standalone-slots.ts";
import {
  chooseStartModel,
  fixedModelRetryRefusal,
  type StartChoice,
} from "../sessions/start-model.ts";
import { trackBrokenTools } from "../sessions/tool-broken.ts";
import { devdBinaryFailures, devdUpdatedLine } from "../sessions/versions.ts";
import { builtWorktreePath, cloneRoot } from "../sessions/worktree.ts";
import { openRefusalBlocker } from "../tick/blocker.ts";
import { clearEngineerSnapshot, recordEngineerRead } from "../tick/card-rev.ts";
import { preflightVerdict } from "../tick/preflight.ts";
import { goodFor } from "../tick/release.ts";
import {
  type CardError,
  describeCardError,
  isClosedState,
  type OpenConnection,
  openTlConnection,
  RELEASE_TITLE,
  readCard,
  refuseCardContent,
  showCardBody,
  writeRefusal,
} from "../trackers/cards.ts";
import { moveStageAside } from "../trackers/stage.ts";
import type { TrackerCardDetail } from "../trackers/tracker.ts";
import { decisionOf } from "./admission-decision.ts";
import { parseCommand } from "./args.ts";
import { resolveCardArg } from "./card-arg.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { loadDesign } from "./design-load.ts";
import { workerLegacyAdmission } from "./hq-call.ts";
import { ensureSlotClone } from "./machine.ts";
import { machineDepsOf, machineSizeOf } from "./machine-deps.ts";
import { callerEnv, sessionProject } from "./session-project.ts";

const USAGE = `usage: devd spawn <role> [--card <id>] [--project <name>] [--prompt <text>] [--allow-done] [--override --reason <text>] [--no-hq] [--repo <name>]... [--machine <alias>] [--worktree <path>] [--tool <name>]... [--model <name>] [--tier <low|mid|high> --tier-reason <text>] [--tester] [--verifier [--landing <seq> | --rehearse]] [--topic <words>] [--period <YYYY-MM-DD|YYYY-Www|YYYY-MM-DD-p<n>>]

  em                                 the Engineering Manager; no card or project
  operator                           the operator at ops, when operator.enabled is true; no card or project
  planner --project <name> --topic <words>
                                     a Planner; the session is named planner:<name>:<slug of topic>
  retro --period <YYYY-MM-DD|YYYY-Www>  the retro of the tick for a day or a week, the owner only; the model is
                                     models.retro, else the last name of the step_up list
  tl --project <name>                the Tech Lead of a project in the config
  engineer --card <id> [--project <name>]
                                     an Engineer for a card, in the card's worktree of the
                                     repo devd spawn runs in (--project: the card's project,
                                     needed when the config has more than one)
  --worktree <path> --machine <alias>  continue a stopped owner's existing worktree; keep files and branch
  --machine <alias>                  Engineer only: start a new worktree on this machine; refused
                                     when it cannot take it
  --repo <name>                      Engineer repository in a multi-repo project; repeat it for a
                                     card that changes several (the first is the primary)
  --prompt <text>                    the session's first message
  --no-hq                            Engineer only: never place the session on hq
  --allow-done                       Engineer only: start the card although the tracker shows
                                     it in the done state (the spawn is refused otherwise)
  --tool <name>                      Engineer only: also load this tool; repeat it or give a comma
                                     list; each must be in sessions.engineer.extra_tools
  --model <name>                     Engineer only, owner only: use a configured model alias or
                                     an unambiguous model name. A TL picks with --tier.
  --tier <name>                      Engineer only: run the model of this cost tier instead of the
                                     tier the rules suggest; never above max_tier
  --tier-reason <text>               why the tier was picked; --tier needs it
  --tester                           Engineer only: start the Tester, which writes the card's
                                     failing tests first, instead of the Engineer
  --verifier                         Engineer only: start the verifier of a landed card, in the
                                     card's worktree; its model is verifier_model
  --rehearse                         With --verifier: rehearse the live checks of the open request
                                     on the card branch, before the code review; no landing
  --landing <seq>                    With --verifier: verify the landing with this seq, not the
                                     newest one

Prints the session's address. Exits 1 when a limit or the machine refuses the session.
`;

const SpawnFlags = z.strictObject({
  repo: z.array(z.string().min(1)).optional(),
  machine: z.string().min(1).optional(),
  worktree: z.string().min(1).optional(),
  card: CardRef.optional(),
  project: z.string().min(1).optional(),
  prompt: z.string().min(1).optional(),
  "allow-done": z.boolean().optional(),
  override: z.boolean().optional(),
  reason: z.string().trim().min(1).optional(),
  "no-hq": z.boolean().optional(),
  tool: z.array(z.string().min(1)).optional(),
  model: z.string().min(1).optional(),
  tier: TierName.optional(),
  "tier-reason": z.string().trim().min(1).optional(),
  tester: z.boolean().optional(),
  verifier: z.boolean().optional(),
  rehearse: z.boolean().optional(),
  landing: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .optional(),
  "expect-landing-commit": z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  topic: z.string().min(1).optional(),
  period: z
    .string()
    .regex(
      /^[0-9]{4}-(W[0-9]{2}|[0-9]{2}-[0-9]{2}(-p[0-9]+)?)$/,
      "--period is a date such as 2026-12-08, an ISO week such as 2026-W50, or a date and a problem such as 2026-12-08-p412",
    )
    .optional(),
});
type SpawnFlags = z.infer<typeof SpawnFlags>;

/** The tools and the model a spawn chose for an Engineer; unset fields: none chosen. */
export type SpawnChoice = {
  readonly extraTools?: string[];
  readonly model?: string;
  readonly launch?: EngineerLaunch;
  /** The tier a TL picked and why; the launch model comes from it. */
  readonly tier?: { readonly tier: TierName; readonly reason: string };
  readonly tester?: boolean;
  readonly verifier?: boolean;
};

/** Why `--tier` and `--tier-reason` are refused: a missing reason, no tiers, or a tier above `max_tier`. */
function tierFlagRefusal(
  flags: Pick<SpawnFlags, "tier" | "tier-reason">,
  config: Config,
): string | null {
  if (flags.tier === undefined)
    return flags["tier-reason"] === undefined ? null : "--tier-reason needs --tier";
  if (flags["tier-reason"] === undefined && config.tiers !== undefined)
    return "--tier needs --tier-reason <text>";
  // The tier's model depends on the card's default provider, which only the start choice knows.
  if (config.tiers === undefined)
    return `--tier ${flags.tier}: config has no tiers; spawn without the flag to run the default model`;
  const allowed = tierAllowed(config, flags.tier);
  return allowed.ok ? null : `--tier ${flags.tier}: ${allowed.error}`;
}

/** The model and launch of `--model`: a registry alias names both, a model name only itself. */
function modelFlag(
  flag: string | undefined,
  config: Config,
): Result<{ model?: string; launch?: EngineerLaunch }, string> {
  if (flag === undefined) return ok({});
  const aliased = registryRefOf(config, flag);
  const models = modelSet(config);
  if (aliased === undefined && !models.includes(flag))
    return err(
      `--model ${flag} is not a model in the config (allowed: ${models.join(", ") || "none"})${config.model_registry === undefined ? "" : "; aliases are set in model_registry"}`,
    );
  const launch = launchOfRef(aliased);
  return ok({ model: aliased?.model ?? flag, ...(launch === undefined ? {} : { launch }) });
}

/**
 * The tools and the model of `--tool` and `--model`, checked against the config. A comma
 * list is split, and a name given twice counts once.
 */
export function spawnChoice(
  flags: Pick<SpawnFlags, "tool" | "model" | "tier" | "tier-reason" | "tester" | "verifier">,
  config: Config,
): Result<SpawnChoice, string> {
  const named = (flags.tool ?? []).flatMap((t) => t.split(",")).map((t) => t.trim());
  const tools = [...new Set(named.filter((t) => t !== ""))];
  const allowed = extraToolsOf(config);
  const tool = tools.find((t) => !allowed.includes(t));
  if (tool !== undefined)
    return err(
      `--tool ${tool} is not in sessions.engineer.extra_tools (allowed: ${allowed.join(", ") || "none"})`,
    );
  const modelChoice = modelFlag(flags.model, config);
  if (!modelChoice.ok) return err(modelChoice.error);
  const tierRefused = tierFlagRefusal(flags, config);
  if (tierRefused !== null) return err(tierRefused);
  return ok({
    ...(tools.length === 0 ? {} : { extraTools: tools }),
    ...modelChoice.value,
    ...(flags.tier === undefined
      ? {}
      : { tier: { tier: flags.tier, reason: flags["tier-reason"] ?? "" } }),
    ...(flags.tester === true ? { tester: true } : {}),
    ...(flags.verifier === true ? { verifier: true } : {}),
  });
}

/**
 * Who may choose tools or a model: the owner, or a live session that may act as a TL.
 * The caller's secret is checked; null means allowed, and so does a spawn with no choice.
 */
export function choiceRefusal(
  choice: SpawnChoice | undefined,
  env: CliDeps["env"],
  store: Store,
): string | null {
  if (choice?.extraTools === undefined && choice?.model === undefined && choice?.tier === undefined)
    return null;
  const caller = callerOf(env, store);
  if (!caller.ok) return caller.error;
  if (isOperator(caller.value.from)) return null;
  if (choice.model !== undefined)
    return "--model with a raw model name is for the owner only; pick a cost tier with --tier, or spawn without the flag to run the default model";
  const row = store.getSession(caller.value.from);
  return mayActAs(row?.role, "tl")
    ? null
    : "--tool and --tier may be given by the owner, a TL or the EM only";
}

/** The caller's refusal of a chosen tool or model, else the decision of `--override`. */
function callerDecision(
  flags: SpawnFlags,
  parsed: Parsed,
  env: CliDeps["env"],
  store: Store,
): ReturnType<typeof decisionOf> {
  const { choice, target, project } = parsed;
  if (target.role === "retro") {
    const caller = callerOf(callerEnv(env), store);
    if (!caller.ok) return caller.error;
    return isOperator(caller.value.from)
      ? decisionOf(flags, env, store)
      : "only the owner starts a retro";
  }
  if (target.role === "engineer" && choice?.verifier === true) {
    const refused = verifierCallerRefusal(project, env, store);
    if (refused !== null) return refused;
  }
  return choiceRefusal(choice, env, store) ?? decisionOf(flags, env, store);
}

/** A verifier can have staging access, so an Engineer cannot choose to start one. */
export function verifierCallerRefusal(
  project: string | null,
  env: CliDeps["env"],
  store: Store,
): string | null {
  const caller = callerOf(callerEnv(env), store);
  if (!caller.ok) return caller.error;
  if (isOperator(caller.value.from)) return null;
  const row = store.getSession(caller.value.from);
  return isEmRole(row?.role) || (row?.role === "tl" && row.project === project)
    ? null
    : "only the owner, EM or the card's team lead may start a verifier";
}

/** `project` is the Engineer's card's project, whose connection moves the card. */
type Parsed = {
  readonly target: SessionTarget;
  /** The tools and the model the flags chose; empty for none. */
  readonly choice?: SpawnChoice;
  readonly repo: string | null;
  readonly project: string | null;
  /** The project's configured repo path, which preflight checks; null for the EM. */
  readonly projectRepo: string | null;
  readonly repoKey?: string;
  /** Every repo of a card of several repositories, the primary first. */
  readonly repos?: readonly { readonly key: string; readonly path: string }[];
};

/** What names an Engineer's repos besides the flags: read from the store before the spawn. */
type RepoSources = Omit<CardRepoSources, "flags">;
const NO_SOURCES: RepoSources = { stored: [], lines: [] };

type Projects = NonNullable<Config["projects"]>;

function tlTarget(flags: SpawnFlags, projects: Projects): Result<Parsed, string> {
  if (flags.card !== undefined) return err("a TL takes no --card");
  if (flags.project === undefined) return err("a TL needs --project");
  if (!Object.hasOwn(projects, flags.project))
    return err(`no project named "${flags.project}" in the config`);
  return ok({
    target: { role: "tl", project: flags.project },
    repo: null,
    project: null,
    projectRepo: projects[flags.project]?.repo ?? null,
  });
}

function plannerTarget(flags: SpawnFlags, projects: Projects): Result<Parsed, string> {
  if (flags.card !== undefined) return err("a Planner takes no --card");
  if (flags.project === undefined) return err("a Planner needs --project");
  if (!Object.hasOwn(projects, flags.project))
    return err(`no project named "${flags.project}" in the config`);
  const topic = topicSlug(flags.topic ?? "");
  if (topic === "") return err("a Planner needs --topic");
  return ok({
    target: { role: "planner", project: flags.project, topic },
    repo: null,
    project: null,
    projectRepo: projects[flags.project]?.repo ?? null,
  });
}

/** An Engineer's card belongs to --project, or to the only project in the config. */
function engineerTarget(
  flags: SpawnFlags,
  projects: Projects,
  sources: RepoSources,
): Result<Parsed, string> {
  if (flags.card === undefined) return err("an Engineer needs --card");
  const names = Object.keys(projects);
  const project = flags.project ?? (names.length === 1 ? names[0] : undefined);
  if (project === undefined)
    return err(`choose the card's project with --project (one of: ${names.join(", ") || "none"})`);
  const resolved = resolveCardRepos({ projects }, project, {
    ...sources,
    flags: flags.repo ?? [],
    override: flags.override === true,
  });
  if (!resolved.ok) return resolved;
  const [primary] = resolved.value;
  if (primary === undefined) return err(`project ${project} has no repository`);
  const repos = resolved.value.flatMap((r) =>
    r.key === undefined ? [] : [{ key: r.key, path: r.path }],
  );
  if (repos.length > 1 && flags.worktree !== undefined)
    return err("a card of several repositories cannot continue an existing worktree");
  return ok({
    target: { role: "engineer", card: flags.card },
    repo: primary.path,
    project,
    projectRepo: primary.path,
    ...(primary.key === undefined ? {} : { repoKey: primary.key }),
    ...(repos.length > 1 ? { repos } : {}),
  });
}

/** The roles `devd spawn` starts. */
const SpawnRole = z.enum(["em", "tl", "engineer", "planner", "operator", "retro"]);
type SpawnRole = z.infer<typeof SpawnRole>;

function existingFlags(role: SpawnRole, flags: SpawnFlags): string | null {
  if (flags.topic !== undefined && role !== "planner") return "--topic applies to a Planner only";
  if (flags.period !== undefined && role !== "retro") return "--period applies to a retro only";
  if ((flags.machine !== undefined || flags.worktree !== undefined) && role !== "engineer")
    return "--machine and --worktree apply to an Engineer only";
  if (flags.worktree !== undefined && !isAbsolute(flags.worktree))
    return "--worktree needs an absolute path";
  if (flags.rehearse === true && flags.verifier !== true) return "--rehearse needs --verifier";
  if (flags.rehearse === true && flags.landing !== undefined)
    return "--rehearse runs on the branch, so it takes no --landing";
  return null;
}

/** The first flag given that only an Engineer takes, for another role; null when none. */
function engineerOnlyFlag(role: SpawnRole, flags: SpawnFlags): string | null {
  if (role === "engineer") return null;
  const given: [string, boolean][] = [
    ["--repo", flags.repo !== undefined],
    ["--allow-done", flags["allow-done"] === true],
    ["--no-hq", flags["no-hq"] === true],
    ["--tool", flags.tool !== undefined],
    ["--model", flags.model !== undefined],
    ["--tier", flags.tier !== undefined],
    ["--tier-reason", flags["tier-reason"] !== undefined],
    ["--tester", flags.tester === true],
    ["--verifier", flags.verifier === true],
    ["--rehearse", flags.rehearse === true],
    ["--landing", flags.landing !== undefined],
  ];
  const flag = given.find(([, set]) => set)?.[0];
  return flag === undefined ? null : `${flag} applies to an Engineer only`;
}

/** The operator target: refused unless `operator.enabled` is true, and it takes no card or project. */
function operatorTarget(flags: SpawnFlags, config: Config): Result<Parsed, string> {
  if (config.operator?.enabled !== true)
    return err("the operator runs only when operator.enabled is true in the config");
  if (flags.card !== undefined || flags.project !== undefined)
    return err("the operator takes no --card or --project");
  return ok({ target: { role: "operator" }, repo: null, project: null, projectRepo: null });
}

/** The variable the tick sets on a `devd spawn` it runs: the rule that asked for the start. */
export const TICK_RULE_VAR = "DEVD_TICK_RULE";

/** The environment with the tick's marker removed, so the new session does not inherit it. */
function withoutTickRule(env: CliDeps["env"]): CliDeps["env"] {
  const { [TICK_RULE_VAR]: _rule, ...rest } = env;
  return rest;
}

/** Who asked for a start: the tick with its rule, a session (a lead) by its id, else the owner. */
function startedBy(
  env: CliDeps["env"],
  store: Store,
): { readonly by: string; readonly rule?: string } {
  const rule = env[TICK_RULE_VAR];
  if (rule !== undefined && rule !== "") return { by: "tick", rule };
  const caller = callerOf(env, store);
  return caller.ok && caller.value.kind === "session" ? { by: caller.value.from } : { by: "owner" };
}

/** The retro target: one period, the configured model, no card or project. */
function retroTarget(flags: SpawnFlags, config: Config): Result<Parsed, string> {
  if (flags.card !== undefined || flags.project !== undefined)
    return err("a retro takes no --card or --project");
  if (flags.period === undefined) return err("a retro needs --period");
  const model = retroModelRef(config);
  if (model === undefined) return err("set models.retro, or a step_up list, to run a retro");
  return ok({
    target: { role: "retro", period: flags.period, model: model.model },
    repo: null,
    project: null,
    projectRepo: null,
  });
}

/** The flags with `--card` as a key and `--project` as the project that serves it (D3, D4). */
function withResolvedCard(flags: SpawnFlags, config: Config, deps: CliDeps): SpawnFlags | string {
  if (flags.card === undefined) return flags;
  // A project with no connection has no workspace: the start refuses it as before.
  const named = flags.project === undefined ? undefined : config.projects?.[flags.project];
  if (named !== undefined && named.connection === undefined) return flags;
  // A config with no connection has no workspace to key by.
  if (!Object.values(config.projects ?? {}).some((p) => p.connection !== undefined)) return flags;
  const resolved = resolveCardArg(config, undefined, deps, flags.card, flags.project);
  if (!resolved.ok) return resolved.error;
  return { ...flags, card: resolved.value.key, project: resolved.value.project };
}

/** The session target the flags name, checked against the config's projects. */
function targetOf(
  role: SpawnRole,
  flags: SpawnFlags,
  config: Config,
  sources: RepoSources = NO_SOURCES,
): Result<Parsed, string> {
  const projects = config.projects ?? {};
  const adoption = existingFlags(role, flags);
  if (adoption !== null) return err(adoption);
  const engineerOnly = engineerOnlyFlag(role, flags);
  if (engineerOnly !== null) return err(engineerOnly);
  switch (role) {
    case "em":
      if (flags.card !== undefined || flags.project !== undefined)
        return err("the EM takes no --card or --project");
      return ok({ target: { role }, repo: null, project: null, projectRepo: null });
    case "operator":
      return operatorTarget(flags, config);
    case "retro":
      return retroTarget(flags, config);
    case "tl":
      return tlTarget(flags, projects);
    case "planner":
      return plannerTarget(flags, projects);
    case "engineer": {
      const choice = spawnChoice(flags, config);
      if (!choice.ok) return choice;
      const parsed = engineerTarget(flags, projects, sources);
      return parsed.ok ? ok({ ...parsed.value, choice: choice.value }) : parsed;
    }
    default:
      return assertNever(role);
  }
}

/**
 * Moves a spawned Engineer's card to in_progress. A project without a tracker connection
 * has nothing to move; any other failure is a warning (see moveStageAside).
 */
async function moveToInProgress(
  card: string,
  project: string,
  config: Config,
  at: {
    readonly store: Store;
    readonly logger: Logger;
    readonly deps: CliDeps;
    readonly home: string;
  },
): Promise<string | null> {
  const { store, logger, deps, home } = at;
  const open = openTlConnection(config, project, deps.env, home, deps.tracker);
  if (!open.ok) {
    if (open.error.kind === "no-connection") return null;
    const warning = `could not move ${trackerIdOf(card)} to in_progress: ${describeCardError(open.error)}`;
    logger.log({ kind: "message", level: "warn", text: warning });
    return warning;
  }
  return moveStageAside(
    { store, clock: deps.clock, logger },
    open.value,
    card,
    "in_progress",
    "spawn",
  );
}

/** Writes a long card text to `<home>/briefs/<card>.md`; the message that names the file. */
function briefFile(
  card: string,
  full: string,
  home: string,
  logger: Logger,
): { readonly text: string; readonly written: boolean } {
  const written = writeBriefFile(card, full, home);
  if (written.ok) return { text: briefMessage(card, written.value), written: true };
  logger.log({
    kind: "message",
    level: "warn",
    text: `could not write the brief file for card ${trackerIdOf(card)}: ${written.error}`,
  });
  return {
    text: `The card text could not be written to a file (${written.error}). Ask the TL for the goal and the acceptance criteria.`,
    written: false,
  };
}

/** Render the exact card snapshot validated before admission; never re-read the tracker. */
function cardBrief(
  card: string,
  at: {
    readonly logger: Logger;
    readonly store: Store;
    readonly home: string;
  },
): () => Promise<string> {
  const { logger, store, home } = at;
  const text = store.latestCardText(card);
  return async () => {
    if (text === null) {
      clearEngineerSnapshot(store, card);
      return "The validated card text is unavailable. Ask the TL for the goal and the acceptance criteria.";
    }
    const { title, description } = text;
    const full = fullCardText(card, title, description);
    if (full.length <= BRIEF_FILE_THRESHOLD) {
      recordEngineerRead(store, card, { title, description });
      return full;
    }
    const brief = briefFile(card, full, home, logger);
    if (brief.written) recordEngineerRead(store, card, { title, description });
    else clearEngineerSnapshot(store, card);
    return brief.text;
  };
}

/** Moves a spawned Engineer's card to in_progress; the warning text, or null. */
async function moveStarted(
  parsed: Parsed,
  config: Config,
  store: Store,
  logger: Logger,
  deps: CliDeps,
): Promise<string | null> {
  if (parsed.target.role !== "engineer" || parsed.project === null) return null;
  const home = devdHome(deps.env);
  return moveToInProgress(parsed.target.card, parsed.project, config, {
    store,
    logger,
    deps,
    home,
  });
}

/** The other configured clones of the project, in configured order. */
function siblingRepos(config: Config, project: string | null, repo: string | null): string[] {
  if (project === null) return [];
  return projectRepositories(config, project)
    .map((r) => r.path)
    .filter((path) => path !== repo);
}

/** The refusal text when a check fails before anything is created, else null. */
export async function refuseOnPreflight(
  repo: string | null,
  role: string,
  logger: Logger,
  deps: CliDeps,
  phase?: "setup",
  minCores = 1,
  siblingRepos: readonly string[] = [],
  runner?: "codex" | "claude",
  store?: Store,
  host: string = HQ_MACHINE,
): Promise<string | null> {
  if (deps.preflightFailures !== undefined) {
    const lines = await deps.preflightFailures();
    return lines.length === 0
      ? null
      : `devd spawn: refused, nothing was created:\n${lines.join("")}`;
  }
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  const codexNeeded = loaded.ok ? codexConfigured(loaded.value) : false;
  const machine: MachineDeps = {
    ...machineDepsOf(deps, logger),
    ...(store === undefined
      ? {}
      : {
          onToolReport: (tools, broken) =>
            trackBrokenTools(store, host, tools, broken, codexNeeded),
        }),
  };
  // A session with no project repo still ends through the devd on PATH, and runs the tools.
  const failures =
    repo === null
      ? [...(await devdBinaryFailures(machine)), ...(await toolChecks(machine))]
      : phase === "setup"
        ? [
            ...(await projectFailuresWithSetup(repo, machine, siblingRepos)),
            ...(await toolChecks(machine)),
          ]
        : await preflight(repo, deps.cwd, machine, role, minCores, siblingRepos, runner);
  if (failures.length === 0) return null;
  const lines = failures.map((f) => `  ${f.check}: ${f.detail}\n    fix: ${f.fix}\n`);
  const only = failures.length === 1 ? failures[0] : undefined;
  const first =
    only?.check === "devd-binary" && only.newer !== undefined
      ? devdUpdatedLine(only.newer.installed, only.newer.running)
      : `devd spawn: refused, nothing was created: ${failures.map((f) => f.check).join(", ")}`;
  return `${first}\n${lines.join("")}`;
}

/**
 * The refusal text when the Engineer cap is reached, else null. A verifier is not refused
 * here: one on HQ takes no Engineer slot, and placement holds a worker verifier to the cap.
 */
function refuseCap(
  store: Store,
  config: Config,
  verifier: boolean,
  project: string | null,
): string | null {
  if (verifier) return null;
  const engineers = store
    .runningSessions()
    .filter((r) => r.role === "engineer" && !isHqVerifier(r));
  const projectCap = project === null ? undefined : config.projects?.[project]?.max_engineers;
  if (project !== null && projectCap !== undefined) {
    const own = engineers.filter((r) => r.project === project).length;
    if (own >= projectCap)
      return `devd spawn: refused: project cap ${projectCap} reached for ${project} (${own} Engineers run); nothing was created\n`;
  }
  const cap = config.maxEngineers;
  return cap !== undefined && engineers.length >= cap
    ? `devd spawn: refused: engineer cap ${cap} reached (${engineers.length} Engineers run); nothing was created\n`
    : null;
}

/** What the checks of a card's own tracker text found: a refusal, and whether it adds a migration. */
type CardRead = { readonly refusal: string | null; readonly migration: boolean };

const NOT_REFUSED: CardRead = { refusal: null, migration: false };

function spawnMembershipRefusal(
  config: Config,
  card: string,
  project: string,
  connection: string,
  read: TrackerCardDetail,
): string | null {
  const actual = { id: read.projectId, name: read.project };
  const protectedProject = matchingTrackerProjects(config, connection, actual).some(
    (name) => projectEvidence(config, name) !== undefined,
  );
  return protectedProject || requiresEvidenceMembership(config, project)
    ? evidenceMembershipRefusal(config, card, project, connection, actual)
    : null;
}

/**
 * The refusal text when the tracker shows the Engineer's card in the project's done state, or
 * its Decided block is malformed, else null. A connection used by evidence-backed projects
 * requires a current tracker read. Other projects can use the existing offline guard.
 */
async function refuseRead(
  config: Config,
  at: {
    readonly role: string;
    readonly card: string | undefined;
    readonly project: string | null;
    readonly allowDone: boolean;
    readonly verifier: boolean;
    readonly store: Store;
    readonly deps: CliDeps;
    readonly home: string;
  },
): Promise<CardRead> {
  const { role, card, project, allowDone, verifier, store, deps, home } = at;
  if (role !== "engineer" || card === undefined || project === null) return NOT_REFUSED;
  const tracked = !allowDone && requiresCardEvidenceMembership(config, store, project, card);
  const refused = (reason: string): CardRead => ({
    refusal: `devd spawn: refused: ${reason}; nothing was created\n`,
    migration: false,
  });
  if (tracked && !requiresEvidenceMembership(config, project))
    return refused(
      `the configured project no longer owns the saved tracker connection for ${trackerIdOf(card)}`,
    );
  const auth = tracked ? callerOf(callerEnv(deps.env), store) : null;
  if (auth?.ok === false) return refused(auth.error);
  const roleFromStore =
    auth?.value.kind === "session" ? store.getSession(auth.value.from)?.role : undefined;
  const trackerEnv = tracked ? { ...deps.env, DEVD_ROLE: roleFromStore } : deps.env;
  const unavailable = (error: CardError): CardRead =>
    tracked
      ? refused(
          `cannot confirm the current tracker project for ${trackerIdOf(card)}: ${describeCardError(error)}`,
        )
      : {
          refusal:
            cachedMalformed(config, project, card, store, allowDone) ??
            refuseCap(store, config, verifier, project),
          migration: false,
        };
  const open = openTlConnection(config, project, trackerEnv, home, deps.tracker);
  if (!open.ok) return unavailable(open.error);
  const read = await readCard(open.value, card);
  if (!read.ok) return unavailable(read.error);
  const wrongProject = allowDone
    ? null
    : spawnMembershipRefusal(config, card, project, open.value.name, read.value);
  if (wrongProject !== null) return refused(wrongProject);
  // A card outside the project's tracker projects is never started, session row or not.
  const outside = allowDone ? null : await writeRefusal(store, open.value, card);
  if (outside !== null) return refused(describeCardError(outside));
  return validateTrackerCard(
    config,
    { card, store, deps, allowDone, verifier, project },
    open.value,
    read.value,
  );
}

async function validateTrackerCard(
  config: Config,
  context: {
    card: string;
    store: Store;
    deps: CliDeps;
    allowDone: boolean;
    verifier: boolean;
    project: string;
  },
  open: OpenConnection,
  read: TrackerCardDetail,
): Promise<CardRead> {
  const { allowDone, card, deps, store, verifier, project } = context;
  if (isClosedState(open, read.state) && !allowDone) {
    return {
      refusal: `devd spawn: refused: card ${trackerIdOf(card)} is in ${read.state.name}; an explicit decision needs --override --reason "<text>"; nothing was created\n`,
      migration: false,
    };
  }
  const content = await refuseCardContent(open, { ...read, id: trackerIdOf(card) }, (base) =>
    outsideReason(store, base, open.name),
  );
  if (content !== null) return { refusal: content, migration: false };
  const decided = parseDecided(read.description);
  if (!decided.ok) {
    return {
      refusal: `devd spawn: refused: card ${trackerIdOf(card)} has a ${describeDecidedError(decided.error)}; nothing was created\n`,
      migration: false,
    };
  }
  const criteria = readCriteria(read.description);
  if (!criteria.ok) {
    return {
      refusal: `devd spawn: refused: card ${trackerIdOf(card)} has a ${describeCriteriaError(criteria.error)}; nothing was created\n`,
      migration: false,
    };
  }
  await showCardBody({ store, clock: deps.clock }, open, card, read);
  store.saveCardText({
    card_id: card,
    connection: open.name,
    title: read.title,
    description: read.description,
    saved_at: deps.clock.now(),
  });
  const migration = addsStoreMigration(decided.value);
  // A release card takes no part in the cap.
  if (RELEASE_TITLE.test(read.title)) return { refusal: null, migration };
  return { refusal: refuseCap(store, config, verifier, project), migration };
}

/** An outage must not turn a known malformed saved card into an overrideable one. */
function cachedMalformed(
  config: Config,
  project: string,
  card: string,
  store: Store,
  override: boolean,
): string | null {
  const text = store.latestCardText(card)?.description;
  if (text === undefined)
    return override
      ? `devd spawn: refused: card ${trackerIdOf(card)} could not be validated: tracker unavailable and no saved card text; nothing was created\n`
      : null;
  // The tick reads the same refusal: one reader of the saved text.
  const refused = admissionRefusalOf(store, config, project, card);
  return refused?.code !== "card-gap"
    ? null
    : `devd spawn: refused: card ${trackerIdOf(card)} has ${refused.detail.replace(/^card \S+ cannot be started: /, "")}; nothing was created\n`;
}

/** The landing check, then the done-state and Decided checks, for an Engineer's card. */
async function refuseCard(
  store: Store,
  config: Config,
  at: {
    readonly wanted: SessionTarget;
    readonly project: string | null;
    readonly allowDone: boolean;
    readonly verifier: boolean;
    readonly deps: CliDeps;
    readonly home: string;
  },
): Promise<CardRead> {
  const { wanted, project, allowDone, verifier, deps, home } = at;
  const card = wanted.role === "engineer" ? wanted.card : undefined;
  if (
    card !== undefined &&
    config.hq !== undefined &&
    !(await workerCanStartLegacy(config, store, deps, project, card))
  ) {
    return {
      refusal: "devd spawn: run this Engineer start on headquarters for admission\n",
      migration: false,
    };
  }
  return refuseRead(config, {
    role: wanted.role,
    card,
    project,
    allowDone,
    verifier,
    store,
    deps,
    home,
  });
}

async function workerCanStartLegacy(
  config: Config,
  store: Store,
  deps: CliDeps,
  project: string | null,
  card: string,
): Promise<boolean> {
  if (
    projectEvidence(config, project) !== undefined ||
    requiresCardEvidenceMembership(config, store, project, card)
  )
    return false;
  const central = await workerLegacyAdmission(deps, store, {
    session_id: crypto.randomUUID(),
    project,
    card_id: card,
  });
  // A worker that sets its own allowlist needs a valid HQ answer: an outage is no answer.
  return (
    central === "local" || (central === "unavailable" && !issueAllowlistConfigured(config, project))
  );
}

/**
 * The other migration cards the tracker shows done or canceled, each read through the
 * connection of the project of its newest Engineer row. A card with no connection or a
 * failed read is left out, so the check under the lock counts it as in progress.
 */
async function finishedMigrations(
  store: Store,
  config: Config,
  card: string,
  at: { readonly deps: CliDeps; readonly home: string },
): Promise<ReadonlySet<string>> {
  const { deps, home } = at;
  const finished = new Set<string>();
  for (const other of migrationCandidates(store, card)) {
    const project = newestEngineerProject(store, other);
    if (project === null) continue;
    const open = openTlConnection(config, project, deps.env, home, deps.tracker);
    if (!open.ok) continue;
    const read = await readCard(open.value, cardRef(other));
    if (!read.ok) continue;
    const { state } = read.value;
    if (isClosedState(open.value, state)) {
      finished.add(other);
    }
  }
  return finished;
}

/** The migration part of the spawn request: set only for a card read as adding a migration. */
async function migrationOf(
  store: Store,
  config: Config,
  wanted: SessionTarget,
  read: CardRead,
  at: { readonly deps: CliDeps; readonly home: string },
): Promise<{ readonly finished: ReadonlySet<string> } | undefined> {
  if (wanted.role !== "engineer" || !read.migration) return undefined;
  return { finished: await finishedMigrations(store, config, wanted.card, at) };
}

type SyncAt = {
  readonly store: Store;
  readonly deps: CliDeps;
  readonly home: string;
  readonly pluginId: string | undefined;
  readonly releaseRepo: string | undefined;
};

/** Copies HQ's `teams` and `card_team` to a worker that answers. An error names worker, project and key. */
async function projectKeysSync(
  transport: Transport,
  alias: string,
  home: string,
): Promise<Result<void, string>> {
  if (alias === HQ_MACHINE) return ok(undefined);
  let hq: unknown;
  try {
    hq = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  } catch {
    return err(`machine ${alias}: cannot read HQ's config to copy teams and card_team`);
  }
  const synced = await syncProjectKeys(transport, alias, hq);
  return synced.mismatches.length === 0 ? ok(undefined) : err(synced.mismatches.join("; "));
}

/** Puts HQ's devd on a machine that answers. An error holds what the sync said. */
function machineSync(
  transport: Transport,
  at: SyncAt,
): (alias: string) => Promise<Result<void, string>> {
  const { store, deps, home, pluginId, releaseRepo } = at;
  return async (alias) => {
    const version = deps.version ?? VERSION;
    const result = await syncMachineLocked(
      alias,
      version,
      { transport, store, pluginId, releaseRepo },
      { lockDir: join(home, "locks"), clock: deps.clock },
    );
    if (!goodFor(result, version)) return err(`machine ${alias}: devd sync failed: ${result}`);
    return projectKeysSync(transport, alias, home);
  };
}

/** Starts a stopped machine through its provider, waits until it answers and puts HQ's devd on it. */
function machineEnsure(
  machines: NonNullable<Config["machines"]>,
  transport: Transport,
  at: SyncAt & { readonly logger: Logger },
): (alias: string) => Promise<Result<void, string>> {
  const { store, logger, deps } = at;
  const sync = machineSync(transport, at);
  return async (alias) => {
    const provider = machines[alias]?.provider;
    if (provider === undefined) return err(`machine ${alias} has no provider block`);
    const started = await ensureRunning({
      alias,
      provider: (deps.providers ?? providerFor)(provider, {
        clock: deps.clock,
        logger,
        exec: deps.exec,
      }),
      transport,
      store,
      clock: deps.clock,
    });
    if (!started.ok) return started;
    return sync(alias);
  };
}

/** The transport to the other machines: the injected one, or ssh as the config says. */
export function cliTransport(at: {
  readonly logger: Logger;
  readonly home: string;
  readonly deps: CliDeps;
}): Transport {
  const { logger, home, deps } = at;
  const transport =
    deps.transport ??
    machineTransport({
      machines: () => {
        const now = loadConfig(join(home, "config.json"));
        return now.ok ? (now.value.machines ?? {}) : {};
      },
      home,
      clock: deps.clock,
      logger,
      exec: deps.exec,
    });
  const reads = deps.reads;
  if (reads === undefined) return transport;
  // A call that is not one `devd worker` verb is a small ssh call of the pass; the worker
  // client counts the verbs it sends.
  return {
    exec: (machine, argv, opts) => {
      if (!(argv[0] === "devd" && argv[1] === "worker")) reads.count("small_ssh");
      return transport.exec(machine, argv, opts);
    },
    held: (machine) => transport.held?.(machine) ?? null,
  };
}

/** The project's kit and its bytes on HQ, for the worker copy; undefined when the project names none. */
function kitSource(
  config: Config,
  project: string,
  env: CliDeps["env"],
): { readonly name: string; readonly bytes: () => string | null } | undefined {
  const name = kitOf(config, project);
  if (name === null) return undefined;
  return {
    name,
    bytes: () => {
      try {
        return readFileSync(kitPath(env, name), "utf8");
      } catch {
        return null;
      }
    },
  };
}

/**
 * The bytes of HQ's repo config of the project's repo, or null when HQ has no such file.
 * Any other read error is thrown: the setup refuses the spawn with it.
 */
export function hqRepoConfig(
  config: Config,
  project: string,
  repoKey: string | undefined,
): string | null {
  const repo = selectRepository(config, project, repoKey);
  if (!repo.ok) return null;
  const file = join(repo.value.path, ".devd", "config.json");
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
    throw new Error(`cannot read HQ's ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** What a spawn needs to use other machines: their transport, worker client and wake step. */
export function machineDeps(
  config: Config,
  at: {
    readonly store: Store;
    readonly logger: Logger;
    readonly home: string;
    readonly deps: CliDeps;
  },
): Pick<
  SpawnDeps,
  | "transport"
  | "worker"
  | "ensure"
  | "sync"
  | "syncConfig"
  | "version"
  | "workerSetup"
  | "workerClone"
> {
  const { store, logger, home, deps } = at;
  if (config.machines === undefined) return {};
  const transport = cliTransport({ logger, home, deps });
  const syncAt: SyncAt = {
    store,
    deps,
    home,
    pluginId: config.release?.plugin_id,
    releaseRepo: deps.env.DEVD_RELEASE_REPO || config.release?.repo,
  };
  return {
    transport,
    worker: workerClient(transport, deps.reads),
    workerClone: (request) => ensureSlotClone(transport, request, config, deps, store),
    workerSetup: async (request) => {
      let hq: unknown;
      try {
        hq = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      } catch {
        return err("cannot read HQ's config to repair the worker");
      }
      return ensureWorkerProject(
        transport,
        {
          ...request,
          hq,
          repoConfig: () => hqRepoConfig(config, request.project, request.repoKey),
          kit: kitSource(config, request.project, deps.env),
        },
        { lockDir: join(home, "locks"), clock: deps.clock },
      );
    },
    ensure: machineEnsure(config.machines, transport, { ...syncAt, logger }),
    sync: machineSync(transport, syncAt),
    syncConfig: (alias) => projectKeysSync(transport, alias, home),
    version: deps.version,
  };
}

type CardSourcesAt = {
  readonly card: string;
  readonly project: string | undefined;
  readonly verifier: boolean;
  readonly landingSeq: number | undefined;
};

function priorRepository(
  store: Store,
  config: Config,
  at: CardSourcesAt,
  landing: NewestLanding | null,
): string | undefined {
  const { card, project } = at;
  if (project === undefined) return undefined;
  if (!at.verifier) {
    const session = store.newestEngineerSession(card);
    return session?.project === project ? session.repo_key : undefined;
  }
  const repo = verifierRepository(config, store, card, landing);
  return repo === undefined ? undefined : repositoryKeyForPath(config, project, repo);
}

/** HQ's saved card text, stored membership, and the checkout selected for this launch. */
function storedCardFacts(
  store: Store,
  config: Config,
  at: CardSourcesAt,
): Result<{ saved: string; stored: readonly string[]; prior?: string | undefined }, string> {
  const { card, project, verifier, landingSeq } = at;
  const landing = verifier
    ? landingSeq === undefined
      ? store.newestLanding(card)
      : store.landingBySeq(card, landingSeq)
    : null;
  const recorded = landedVerifierRepoKeys(config, project, landing);
  if (!recorded.ok) return recorded;
  return ok({
    saved: store.latestCardText(card)?.description ?? "",
    stored: recorded.value ?? store.cardRepos(card),
    prior: priorRepository(store, config, at, landing),
  });
}

/**
 * Where an Engineer's card names its repositories: HQ's store, its newest Engineer's repo, then
 * the card's `Repo:` lines. With several named repositories and no stored membership the
 * tracker's text is read, with --repo or without, so the flags are checked against the same
 * lines the tick reads; HQ's saved copy is the answer when the tracker does not reply.
 */
async function cardSources(
  at: CardSourcesAt,
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<Result<RepoSources, string>> {
  const opened = Store.openIn(home, config, deps.clock);
  if (!opened.ok) return err(describeStoreError(opened.error));
  const names = Object.keys(config.projects ?? {});
  const project = at.project ?? (names.length === 1 ? names[0] : undefined);
  let facts: ReturnType<typeof storedCardFacts>;
  try {
    facts = storedCardFacts(opened.value, config, { ...at, project });
  } finally {
    opened.value.close();
  }
  if (!facts.ok) return facts;
  const { saved, stored, prior } = facts.value;
  const named = Object.keys(config.projects?.[project ?? ""]?.repos ?? {}).length;
  if (named < 2 || stored.length > 0) return ok({ stored, prior, lines: repoLines(saved) });
  const open = openTlConnection(config, project, deps.env, home, deps.tracker);
  const read = open.ok ? await readCard(open.value, at.card) : undefined;
  return ok({
    stored,
    prior,
    lines: repoLines(read?.ok === true ? read.value.description : saved),
  });
}

async function inferredTarget(
  role: z.infer<typeof SpawnRole>,
  flags: SpawnFlags,
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<Result<Parsed, string>> {
  const selected =
    role === "em" || role === "operator" ? {} : sessionProject(config, home, deps, flags.project);
  if (selected.error !== undefined) return err(selected.error);
  let sources = NO_SOURCES;
  if (role === "engineer" && flags.card !== undefined) {
    const at = {
      card: flags.card,
      project: selected.project,
      verifier: flags.verifier === true,
      landingSeq: flags.landing === undefined ? undefined : Number(flags.landing),
    };
    const found = await cardSources(at, config, home, deps);
    if (!found.ok) return found;
    sources = found.value;
  }
  return targetOf(
    role,
    { ...flags, ...(selected.project === undefined ? {} : { project: selected.project }) },
    config,
    sources,
  );
}

/** This machine's slot ledger; none when the CLI has no slot ports. */
function slotLedgerOf(
  deps: CliDeps,
  logger: Logger,
  defaultCap: number | undefined,
  hqSlots: number | undefined,
) {
  return deps.slotPorts === undefined
    ? undefined
    : createSlotLedger({ env: deps.env, ports: deps.slotPorts(logger), defaultCap, hqSlots });
}

async function finishSpawn(
  target: Parsed,
  config: Config,
  store: Store,
  logger: Logger,
  deps: CliDeps,
  outcome: { address: string; sessionId: string },
): Promise<void> {
  if (target.target.role === "tl") store.replayToTl(outcome.sessionId);
  const warning = await moveStarted(target, config, store, logger, deps);
  if (warning !== null) deps.err(`devd spawn: warning: ${warning}\n`);
  deps.out(`${outcome.address}\n`);
}

/** The brief an Engineer of a project card starts with; no other session has one. */
function briefMaker(
  wanted: SessionTarget,
  project: string | null,
  deps: Parameters<typeof cardBrief>[1],
): ReturnType<typeof cardBrief> | undefined {
  return wanted.role === "engineer" && project !== null ? cardBrief(wanted.card, deps) : undefined;
}

type EngineerStart = {
  readonly choice: SpawnChoice | undefined;
  readonly escalation: Extract<StartChoice, { ok: true }>["escalation"];
  /** The model the run starts on; null for a role that has no start model. */
  readonly model: string | null;
  /** Set when config has tiers: the tier the run starts on, why it was picked, the suggestion. */
  readonly tier?: {
    readonly tier: TierName;
    readonly reason: string | null;
    readonly suggested: TierName;
  };
};

/**
 * The choice of the spawn with an Engineer's start model in it: fixed at launch and stored on
 * its session. A refusal (a third failed run) goes to the TL as an event. Other roles: as given.
 */
export function engineerStart(
  wanted: SessionTarget,
  config: Config,
  store: Store,
  choice: SpawnChoice | undefined,
  overrideCap = false,
  lane?: string | null,
): Result<EngineerStart, string> {
  if (wanted.role !== "engineer") return ok({ choice, escalation: null, model: null });
  const policy =
    lane == null || wanted.tester === true
      ? null
      : issueLeadPolicy(config, store, lane, wanted.card);
  if (policy !== null)
    return policyEngineerStart(wanted, config, store, choice, policy, overrideCap);
  return legacyEngineerStart(wanted, config, store, choice, overrideCap);
}

function policyEngineerStart(
  wanted: Extract<SessionTarget, { role: "engineer" }>,
  config: Config,
  store: Store,
  choice: SpawnChoice | undefined,
  policy: NonNullable<ReturnType<typeof issueLeadPolicy>>,
  overrideCap: boolean,
): Result<EngineerStart, string> {
  if (choice?.model !== undefined || choice?.tier !== undefined)
    return err("this tech lead's saved policy selects the model and provider for this issue");
  const { model, ...launch } = choice?.verifier === true ? policy.verifier : policy.engineer;
  if (choice?.verifier !== true) {
    const authorized = chooseStartModel(
      config,
      store,
      wanted.card,
      model,
      undefined,
      false,
      launch,
    );
    if (!authorized.ok) return err(authorized.refusal);
    const capped = overrideCap
      ? null
      : fixedModelRetryRefusal(config, store, wanted.card, launch.runner);
    if (capped !== null) return err(capped);
  }
  const disabled = runnerRefusal(config, launch.runner);
  if (disabled !== null) return err(`refused no-fit: waiting for ${launch.provider}: ${disabled}`);
  const refused = codexConfigRefusal(config, store, {
    card: wanted.card,
    runner: launch.runner,
    verifier: choice?.verifier,
  });
  if (refused !== null) return err(`refused runner: model ${model}: ${refused}`);
  return ok({ choice: { ...choice, model, launch }, escalation: null, model });
}

function legacyEngineerStart(
  wanted: Extract<SessionTarget, { role: "engineer" }>,
  config: Config,
  store: Store,
  choice: SpawnChoice | undefined,
  overrideCap: boolean,
): Result<EngineerStart, string> {
  // The verifier runs the model of the config setting, not the card's cost tier.
  if (choice?.verifier === true) {
    const model = verifierModelOf(config);
    const launch = verifierLaunchOf(config);
    return ok({
      choice: { ...choice, model, ...(launch ? { launch } : {}) },
      escalation: null,
      model,
    });
  }
  const start = chooseStartModel(
    config,
    store,
    wanted.card,
    choice?.model,
    choice?.tier?.tier,
    overrideCap,
    choice?.launch,
  );
  if (!start.ok) {
    store.appendEvent("engineer.handoff", { card: wanted.card, reason: start.refusal });
    return err(start.refusal);
  }
  // A model the spawn named (`--model <alias>`) keeps the launch its alias resolved to.
  const launch = start.launch ?? choice?.launch;
  const disabled = launch === undefined ? null : runnerRefusal(config, launch.runner);
  if (disabled !== null) return err(`refused runner: model ${start.model}: ${disabled}`);
  const unenforced = codexConfigRefusal(config, store, {
    card: wanted.card,
    runner: launch?.runner,
    verifier: choice?.verifier,
    tester: wanted.tester,
  });
  if (unenforced !== null) return err(`refused runner: model ${start.model}: ${unenforced}`);
  const run = launch === undefined ? {} : { launch };
  if (start.tier !== undefined)
    return ok({
      choice: { ...choice, model: start.model, ...run },
      escalation: start.escalation,
      model: start.model,
      tier: {
        tier: start.tier.tier,
        reason: choice?.tier?.reason ?? null,
        suggested: start.tier.suggested,
      },
    });
  // A model is named only for a step up or a `--model`; the launch finds the table's model itself.
  if (start.escalation === null && choice?.model === undefined && isLegacyLaunch(launch))
    return ok({ choice, escalation: null, model: start.model });
  return ok({
    choice: { ...choice, model: start.model, ...run },
    escalation: start.escalation,
    model: start.model,
  });
}

/** Stores the tier a run started on, the TL's reason and the rules' suggestion, against the session. */
export function recordTierPick(
  store: Store,
  sessionId: string,
  wanted: SessionTarget,
  start: EngineerStart,
): void {
  if (wanted.role !== "engineer" || start.tier === undefined) return;
  store.appendEvent("engineer.tier", {
    session: sessionId,
    card: wanted.card,
    tier: start.tier.tier,
    reason: start.tier.reason,
    suggested: start.tier.suggested,
    model: start.model,
  });
}

/** Keeps the start model on the new row, so a later config change never moves a resume. */
function pinLaunchModel(store: Store, sessionId: string, model: string | null): void {
  const row = store.getSession(sessionId);
  if (model === null || row === null || row.role !== "engineer" || row.launch_model !== undefined)
    return;
  store.setLaunchChoice(sessionId, {
    ...(row.extra_tools === undefined ? {} : { extra_tools: row.extra_tools }),
    launch_model: model,
  });
}

function recordSpawnDecision(
  wanted: SessionTarget,
  decision: import("../sessions/admit.ts").Override | undefined,
  store: Store,
  escalation: EngineerStart["escalation"],
): void {
  if (wanted.role !== "engineer") return;
  if (escalation !== null)
    store.appendEvent("engineer.escalated", { card: wanted.card, ...escalation });
  if (decision === undefined) return;
  recordOverride(
    store,
    wanted.card,
    store.trackerCardRow(wanted.card)?.connection ?? "",
    decision.actor,
    decision.reason,
    "spawn",
  );
}

function admissionError(refusal: { readonly project: boolean; readonly reason: string }): string {
  const { reason } = refusal;
  const kind = automaticFill() && refusal.project ? " automatic-fill" : "";
  return `devd spawn: refused${kind}: ${reason}; nothing was created\n`;
}

/**
 * The gate of a card's first Engineer start: the newest pre-launch result of the card's current
 * text must be `ready` or `no-checks`. It reads the tracker anew, so it runs under the sessions
 * lock on the text that the start would use. Only a Todo card with no Engineer row and no landing
 * is gated; `--override` passes it and records the verdict it passed.
 */
export function preflightGate(
  config: Config,
  store: Store,
  deps: Pick<CliDeps, "env" | "tracker">,
  home: string,
  at: { readonly project: string; readonly card: string; readonly override: string | null },
): () => Promise<string | null> {
  return async () => {
    const { project, card, override } = at;
    if (store.sessionsNamed(`eng:${card}`).length > 0 || store.eventExists("card.landed", { card }))
      return null;
    const open = openTlConnection(config, project, deps.env, home, deps.tracker);
    if (!open.ok)
      return `preflight: cannot read ${trackerIdOf(card)}: ${describeCardError(open.error)}`;
    const read = await readCard(open.value, card);
    if (!read.ok)
      return `preflight: cannot read ${trackerIdOf(card)}: ${describeCardError(read.error)}`;
    if (![open.value.connection.states.ready, "Todo"].includes(read.value.state.name)) return null;
    const verdict =
      preflightVerdict(store, card, read.value.description ?? "") ?? "not checked yet";
    return gateOutcome(store, card, verdict, override);
  };
}

/** The start gate of a first Engineer start in a project that checks every card; else none. */
function gateOf(
  config: Config,
  store: Store,
  deps: Pick<CliDeps, "env" | "tracker">,
  home: string,
  at: {
    readonly wanted: SessionTarget;
    readonly choice: { tester?: boolean; verifier?: boolean } | undefined;
    readonly project: string | null;
    readonly flags: {
      readonly override?: boolean | undefined;
      readonly reason?: string | undefined;
    };
  },
): (() => Promise<string | null>) | undefined {
  const { wanted, project, flags } = at;
  if (wanted.role !== "engineer" || at.choice?.tester === true || at.choice?.verifier === true)
    return undefined;
  if (project === null || !preflightAllPaths(config, project)) return undefined;
  const override = flags.override === true ? (flags.reason ?? "") : null;
  return preflightGate(config, store, deps, home, { project, card: wanted.card, override });
}

/** Null when the verdict clears the start or an override passes it (and is recorded). */
function gateOutcome(
  store: Store,
  card: string,
  verdict: string,
  override: string | null,
): string | null {
  if (verdict === "ready" || verdict === "no-checks") return null;
  if (override !== null) {
    store.appendEvent("spawn.preflight-override", { card, reason: override, verdict });
    return null;
  }
  return `preflight ${verdict}: card ${trackerIdOf(card)} is not cleared to start; its acceptance checks have no passing result for the current text (--override --reason "<text>" passes it)`;
}

function spawnAdmission(
  wanted: SessionTarget,
  project: string | null,
  config: Config,
  store: Store,
  how: {
    readonly decision: import("../sessions/admit.ts").Override | undefined;
    /** The verifier starts on a landed card by design: the landing refusals are for new work. */
    readonly verifier: boolean;
  },
): { readonly project: boolean; readonly reason: string } | null {
  const { decision } = how;
  if (wanted.role !== "engineer" || how.verifier) return null;
  const tl = project === null ? null : store.newestSessionNamed(`tl:${project}`);
  // A tick start under `start_without_tl` needs no lead; a manual spawn has no automatic fill.
  const needsLead =
    automaticFill() === undefined || project === null || !startWithoutTl(config, project);
  if (needsLead && tlStoppedByPerson(tl)) {
    const stopped = projectStopRefusal(project);
    openRefusalBlocker(store, project, wanted.card, stopped);
    return { project: true, reason: stopped.detail };
  }
  const refusal = admitRefusal(
    "spawn",
    { role: "engineer", card_id: wanted.card, project },
    {
      store,
      config,
    },
    decision,
  );
  if (refusal === null) return null;
  if (!ADMISSION_NO_BLOCKER.includes(refusal.cause))
    openRefusalBlocker(store, project, wanted.card, refusal);
  return { project: false, reason: refusal.detail };
}

/**
 * The folder a new session starts in. A TL or the EM gets its own folder under devd home,
 * so no repo's project files load into it; an Engineer starts in its repo, and a Planner in
 * its project's repo checkout, where its cards' checks run.
 */
export function spawnCwd(parsed: Parsed, cwd: string, home: string): string {
  const { target } = parsed;
  if (target.role === "engineer") return parsed.repo ?? cwd;
  if (target.role === "planner" && parsed.projectRepo !== null) return parsed.projectRepo;
  const dir = join(
    home,
    "sessions",
    target.role === "em"
      ? "em"
      : target.role === "operator"
        ? "ops"
        : target.role === "retro"
          ? "retro"
          : `tl-${target.project}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The Planner's first message: each repo as `<name>=<path>`, the form `check-base --repo` takes. */
function plannerPrompt(
  project: string,
  config: Config,
  prompt: string | undefined,
  topic: string | undefined,
): string {
  const set = config.projects?.[project];
  const repos = Object.entries(set?.repos ?? {}).map(([name, r]) => `${name}=${r.path}`);
  if (repos.length === 0 && set?.repo !== undefined) repos.push(`${project}=${set.repo}`);
  const topicLine = `The owner's topic: ${topic ?? ""}. Open by discussing this topic with the owner; do not ask what the idea is.`;
  const opening =
    prompt === undefined
      ? `Start as the Planner for ${project}. ${topicLine}`
      : `${prompt} ${topicLine}`;
  return `${opening}\nRepositories: ${repos.join(", ") || "none named"}. File each card in the backlog with devd card create, check it with devd review spec, and check its checks on the base with devd roadmap check-base --repo <name>=<path>. Never move a card and never spawn a session.`;
}

function repositoryPrompt(
  target: SessionTarget,
  config: Config,
  prompt: string | undefined,
  topic: string | undefined,
): string | undefined {
  if (target.role === "planner") return plannerPrompt(target.project, config, prompt, topic);
  if (target.role !== "tl") return prompt;
  const repos = config.projects?.[target.project]?.repos;
  if (repos === undefined) return prompt;
  return `${prompt ?? `Start as TL for ${target.project}.`}\nNamed repositories: ${Object.keys(repos).join(", ")}. For each Engineer select --repo <name>; a card with several \`Repo: <name>\` lines needs no --repo and gets one Engineer for all of them; at most one live Engineer per named repository. Never guess an unassigned card's repository.`;
}

function inheritedMachine(flags: SpawnFlags): string | undefined {
  return flags.worktree === undefined ? flags.machine : (flags.machine ?? "hq");
}

/** The project's `min_engineer_cores`, or undefined when unset or the card has no project. */
function minCoresOf(config: Config, project: string | null): number | undefined {
  return project === null ? undefined : config.projects?.[project]?.min_engineer_cores;
}

/** True when the spawn may start a card the tracker shows done: an override, or the verifier. */
const allowsDone = (override: boolean | undefined, choice: SpawnChoice | undefined): boolean =>
  override === true || choice?.verifier === true;

/** A direct legacy worker start stays keyless. A signed worker launch has its own path. */
function projectsForLocalSpawn(config: Config): Config["projects"] {
  return config.hq === undefined ? config.projects : undefined;
}

function isLocalSupervision(
  deps: CliDeps,
  card: string | undefined,
  project: string | null,
): boolean {
  const scope = deps.localSupervision;
  return scope !== undefined && scope.card === card && scope.project === project;
}

/** An explicit owner handoff keeps the stopped builder's retained checkout. */
function operatorRecoveryWorktree(
  target: Parsed,
  flags: SpawnFlags,
  decision: Exclude<ReturnType<typeof callerDecision>, string>,
  store: Store,
): string | undefined {
  const { target: wanted, project, choice } = target;
  if (
    decision?.actor !== "cli" ||
    wanted.role !== "engineer" ||
    wanted.tester === true ||
    choice?.verifier === true ||
    choice?.model === undefined ||
    choice.launch?.runner !== "claude" ||
    choice.tier !== undefined ||
    project === null ||
    savedLeadPolicy(store, project, wanted.card) === null
  )
    return undefined;
  const last = store.newestEngineerSession(wanted.card, true);
  if (
    last?.project !== project ||
    last.launch_runner !== "codex" ||
    last.status !== "gone" ||
    last.exit_reason !== "stop" ||
    flags.machine !== last.machine
  )
    return undefined;
  const worktree = store.getWorktree(wanted.card, last.machine);
  return worktree?.path === last.cwd &&
    (flags.worktree === undefined || flags.worktree === worktree.path)
    ? worktree.path
    : undefined;
}

async function prepareAdmittedStart(
  target: Parsed,
  config: Config,
  store: Store,
  deps: CliDeps,
  options: {
    readonly decision: Exclude<ReturnType<typeof callerDecision>, string>;
    readonly override: boolean | undefined;
    readonly logger: Logger;
    readonly home: string;
    readonly policyLane: string | null | undefined;
  },
): Promise<Result<{ start: EngineerStart; cardRefused: CardRead }, string>> {
  const { target: wanted, project: cardProject, projectRepo, choice } = target;
  const { decision, override, logger, home } = options;
  const card = wanted.role === "engineer" && choice?.tester !== true ? wanted.card : undefined;
  const pendingPolicy =
    card !== undefined && cardProject !== null && policyGoverns(config, store, cardProject, card);
  const preflight = (start: EngineerStart) =>
    refuseOnPreflight(
      projectRepo,
      wanted.role,
      logger,
      deps,
      undefined,
      minCoresOf(config, cardProject),
      siblingRepos(config, cardProject, projectRepo),
      start.choice?.launch?.runner,
      store,
    );
  // Legacy starts keep their original diagnostics. Only an admitted start can capture
  // a lane's policy, and a policy captured by a concurrent spec review takes precedence.
  const legacy = pendingPolicy
    ? null
    : engineerStart(wanted, config, store, choice, decision !== undefined);
  if (legacy?.ok === false) return err(`devd spawn: ${legacy.error}\n`);
  if (legacy?.ok === true) {
    const refused = await preflight(legacy.value);
    if (refused !== null) return err(refused);
  }
  const cardRefused = await refuseCard(store, config, {
    wanted,
    project: cardProject,
    allowDone: allowsDone(override, choice),
    verifier: choice?.verifier === true,
    deps,
    home,
  });
  if (cardRefused.refusal !== null) {
    return err(cardRefused.refusal);
  }
  const admission = spawnAdmission(wanted, cardProject, config, store, {
    decision,
    verifier: choice?.verifier === true,
  });
  if (admission !== null) {
    return err(admissionError(admission));
  }
  const seenRunner = legacy?.value.choice?.launch?.runner;
  const start = engineerStart(
    wanted,
    config,
    store,
    choice,
    decision !== undefined,
    options.policyLane,
  );
  if (!start.ok) return err(`devd spawn: ${start.error}\n`);
  if (legacy === null || seenRunner !== start.value.choice?.launch?.runner) {
    const refused = await preflight(start.value);
    if (refused !== null) return err(refused);
  }
  return ok({ start: start.value, cardRefused });
}

/** The model a session starts on: a retro's own, else the config's. */
function sessionModel(target: SessionTarget, config: Config): ReturnType<typeof claudeModelOf> {
  return target.role === "retro" ? target.model : claudeModelOf(config);
}

/**
 * D6: an Engineer with no `worktrees` row on HQ gets `<repo>/.devd/worktrees/<card>`; a row of
 * another card that holds that path refuses the start before anything is read or written.
 */
async function heldWorktreeRefusal(
  parsed: Parsed,
  flags: SpawnFlags,
  store: Store,
  deps: CliDeps,
  logger: Logger,
): Promise<string | null> {
  const { target } = parsed;
  if (target.role !== "engineer" || target.verifier === true || flags.worktree !== undefined)
    return null;
  if (parsed.repo === null || (parsed.repos?.length ?? 0) > 1) return null;
  if (store.getWorktree(target.card, HQ_MACHINE) !== null) return null;
  const root = await cloneRoot(parsed.repo, { clock: deps.clock, logger });
  if (!root.ok) return null;
  const path = builtWorktreePath(root.value, target.card);
  const held = store.worktreeAtPath(HQ_MACHINE, path);
  return held === null
    ? null
    : `devd spawn: refused: ${path} is held by the worktree row of ${held.card_id}; nothing was created\n`;
}

/** The machine-identity secret reader for a verifier start, when the config names a secret project. */
function spawnSecretReader(config: Config, deps: CliDeps) {
  if (config.staging_signin === undefined) return {};
  return {
    secretReader: metadataSecretReader(fetch, deps.env, config.staging_signin.secret_project),
  };
}

/** On a standalone install: whether the main machine can run a Codex Engineer. */
function localCodexOf(config: Config, standalone: unknown, deps: CliDeps) {
  return standalone === undefined
    ? {}
    : {
        localCodex: {
          configured: config.engineer_runners?.codex !== undefined,
          darwin: (deps.platform ?? process.platform) === "darwin",
        },
      };
}

/** `devd spawn <role>`: the only way a role session starts. */
export async function spawnCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    {
      repo: { type: "string", multiple: true },
      machine: { type: "string" },
      worktree: { type: "string" },
      card: { type: "string" },
      project: { type: "string" },
      prompt: { type: "string" },
      "allow-done": { type: "boolean" },
      override: { type: "boolean" },
      reason: { type: "string" },
      "no-hq": { type: "boolean" },
      tool: { type: "string", multiple: true },
      model: { type: "string" },
      tier: { type: "string" },
      "tier-reason": { type: "string" },
      topic: { type: "string" },
      period: { type: "string" },
      tester: { type: "boolean" },
      verifier: { type: "boolean" },
      rehearse: { type: "boolean" },
      landing: { type: "string" },
      "expect-landing-commit": { type: "string" },
    },
    SpawnFlags,
    z.tuple([SpawnRole]),
  );
  if (!parsed.ok) {
    deps.err(`devd spawn: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const [role] = parsed.value.positionals;
  const flags = withResolvedCard(parsed.value.flags, config.value, deps);
  if (typeof flags === "string") {
    deps.err(`devd spawn: ${flags}\n`);
    return EXIT_USAGE;
  }
  const target = await inferredTarget(role, flags, config.value, home, deps);
  if (!target.ok) {
    deps.err(`devd spawn: ${target.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  // A retro runs on its own model and needs no `claude_model`.
  const model = sessionModel(target.value.target, config.value);
  if (model === undefined) {
    deps.err(
      `devd spawn: set claude_model, the sessions' model, in ${join(home, "config.json")}\n`,
    );
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd spawn: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
  const lockDir = join(home, "locks");
  try {
    const standalone = standaloneLimits(config.value, store.value, machineSizeOf(deps));
    const { target: wanted, project: cardProject } = target.value;
    const held = await heldWorktreeRefusal(target.value, flags, store.value, deps, logger);
    if (held !== null) {
      deps.err(held);
      return EXIT_FAIL;
    }
    // A chosen tool or model is checked against the caller before any reservation or launch.
    const decision = callerDecision(flags, target.value, deps.env, store.value);
    if (typeof decision === "string") {
      deps.err(`devd spawn: ${decision}\n`);
      return EXIT_USAGE;
    }
    const recoveryWorktree = operatorRecoveryWorktree(target.value, flags, decision, store.value);
    const admitted = await prepareAdmittedStart(target.value, config.value, store.value, deps, {
      decision,
      override: flags.override,
      logger,
      home,
      policyLane: recoveryWorktree === undefined ? cardProject : undefined,
    });
    if (!admitted.ok) {
      deps.err(admitted.error);
      return EXIT_FAIL;
    }
    const { start, cardRefused } = admitted.value;
    const makeBrief = briefMaker(wanted, cardProject, { logger, store: store.value, home });
    const migration = await migrationOf(store.value, config.value, wanted, cardRefused, {
      deps,
      home,
    });
    const res = await spawnSession(
      {
        target: target.value.target,
        prompt: repositoryPrompt(wanted, config.value, flags.prompt, flags.topic),
        makeBrief,
        cwd: spawnCwd(target.value, deps.cwd, home),
        env: withoutTickRule(deps.env),
        by: startedBy(deps.env, store.value),
        repoKey: target.value.repoKey,
        repos: target.value.repos,
        existingWorktree: recoveryWorktree ?? flags.worktree,
        startGate: gateOf(config.value, store.value, deps, home, {
          wanted,
          choice: target.value.choice,
          project: cardProject,
          flags: flags,
        }),
        machine: inheritedMachine(flags),
        localSupervision: isLocalSupervision(deps, flags.card, cardProject),
        repo: target.value.repo,
        project: cardProject,
        noHq: flags["no-hq"] === true,
        migration,
        ...(flags.landing === undefined ? {} : { landingSeq: Number(flags.landing) }),
        rehearse: flags.rehearse,
        expectedLandingCommit: flags["expect-landing-commit"],
        ...start.choice,
      },
      {
        store: store.value,
        projects: projectsForLocalSpawn(config.value),
        ...spawnSecretReader(config.value, deps),
        trackerKeys: { config: config.value, env: deps.env },
        design: () => loadDesign(config.value, home, deps, store.value),
        runner: deps.runner({
          ...interactiveRunnerOptions(config.value),
          probeCurrent: (ref) => currentProbe(store.value, ref),
          clock: deps.clock,
          logger,
          lockDir,
          model,
          modelFor: launchModel(config.value, store.value, model),
          limits: (role) => launchLimits(config.value, role),
          effort: launchEffortFor(config.value, store.value),
          env: deps.env,
          traceDir: join(home, "once-trace"),
        }),
        clock: deps.clock,
        logger,
        lockDir,
        rolesDir: join(home, "roles"),
        exec: deps.exec,
        releaseRepo: { env: deps.env.DEVD_RELEASE_REPO, config: config.value.release?.repo },
        goneBudgetMs: deps.goneBudgetMs,
        worktreeGitTimeoutMs: deps.worktreeGitTimeoutMs,
        slots: slotLedgerOf(deps, logger, ledgerCapOf(standalone), config.value.engineer_slots),
        machines: config.value.machines,
        maxEngineers: config.value.maxEngineers,
        onWorker: config.value.hq !== undefined,
        standalone,
        ...localCodexOf(config.value, standalone, deps),
        ...machineDeps(config.value, { store: store.value, logger, home, deps }),
      },
    );
    if (!res.ok) {
      deps.err(`devd spawn: ${describeSpawnError(res.error)}\n`);
      return EXIT_FAIL;
    }
    recordSpawnDecision(wanted, decision, store.value, start.escalation);
    pinLaunchModel(store.value, res.value.sessionId, start.model);
    recordTierPick(store.value, res.value.sessionId, wanted, start);
    await finishSpawn(target.value, config.value, store.value, logger, deps, res.value);
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
