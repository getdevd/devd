import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  claudeModelOf,
  describeConfigError,
  devdHome,
  interactiveRunnerOptions,
  launchEffortFor,
  launchLimits,
  launchModel,
  loadConfig,
  projectNamespace,
  resumeRate,
} from "../core/config.ts";
import { cardRefSafe } from "../core/ids.ts";
import { issueAllowlistConfigured, issueListed } from "../core/issue-allowlist.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { isEmRole } from "../core/role-rank.ts";
import {
  evidenceMembershipRefusal,
  projectEvidence,
  requiresCardEvidenceMembership,
  requiresEvidenceMembership,
} from "../core/spec-evidence.ts";
import { describeStoreError, type SessionRow, Store } from "../core/store.ts";
import { VERSION } from "../core/version.ts";
import { createReach } from "../machines/reach.ts";
import { callerOf } from "../messages/address.ts";
import type { Transport } from "../remote/transport.ts";
import { hasLanding, reopenedStage } from "../sessions/admit.ts";
import { BUCKET_NAMES, type BucketReport, bucketsOfFiles } from "../sessions/claude/buckets.ts";
import {
  auditTranscript,
  claudeProjectsDir,
  readSessionTranscript,
  type TokenSet,
  type TranscriptAudit,
} from "../sessions/claude/transcript.ts";
import {
  bootFromUptime,
  describeLifecycleError,
  findSession,
  type LifecycleDeps,
  localBootMs,
  refreshSessions,
  resumeSession,
  runnerOf,
  stopSession,
} from "../sessions/lifecycle.ts";
import { currentProbe, refOf, sessionAddress } from "../sessions/ref.ts";
import { createRelocator, landedHeadsOf } from "../sessions/relocate.ts";
import { runnerFor } from "../sessions/remote-runner.ts";
import { describeSessionError, type SessionError } from "../sessions/runner.ts";
import { createSlotLedger } from "../sessions/slots.ts";
import { HQ } from "../sessions/spawn.ts";
import { ledgerCapOf, standaloneLimits } from "../sessions/standalone-slots.ts";
import { displayRole } from "../sessions/target.ts";
import { devdBinaryFailures } from "../sessions/versions.ts";
import * as worktrees from "../sessions/worktrees.ts";
import type { LandedLedger } from "../ship/ledger.ts";
import {
  describeCardError,
  openConnection,
  openKeyFileConnection,
  openTlConnection,
  readCard,
  tlConnectionEnvFor,
} from "../trackers/cards.ts";
import { readCardText } from "../trackers/pending.ts";
import {
  applyStageProjections,
  cardsToObserve,
  cardsToProject,
  sendStageToHq,
} from "../trackers/stage.ts";
import type { TrackerFactory } from "../trackers/tracker.ts";
import type { GitRunner } from "../vcs/git.ts";
import { decisionOf } from "./admission-decision.ts";
import { parseCommand, parseFlags } from "./args.ts";
import { resolveCardArg } from "./card-arg.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { workerLegacyAdmission } from "./hq-call.ts";
import { hqStagesOf, ledgerOf, storeHooksOf } from "./ledger-of.ts";
import { machineDepsOf, machineSizeOf } from "./machine-deps.ts";
import { refusalText, typeIntoRow } from "./pane-typing.ts";
import { callerEnv } from "./session-project.ts";
import { choiceRefusal, machineDeps, type SpawnChoice, spawnChoice } from "./spawn.ts";

const STOP_USAGE = `usage: devd stop <session> [--reason <text>] [--retire]

  <session>   a session name (eng:A-1), address (hq/eng:A-1) or session id

Stops the session and records the exit with reason stop. Exits 1 when it is not running.
--retire     retire a TL: records the actor devd, so the stop does not freeze the project's
             Engineers. It needs --reason and is refused for a session that is not a TL.
`;

const RESUME_USAGE = `usage: devd resume <session> [--message <text>] [--override --reason <text>] [--clear-inbox [--keep <id>,<id>...]] [--tool <name>]... [--model <name>]

  <session>          a session name (eng:A-1), address (hq/eng:A-1) or session id
  --message <text>   the resumed session's next message
  --clear-inbox      ack every pending message of the session just before it restarts
  --keep <ids>       with --clear-inbox: message ids (comma separated) to leave pending
  --tool <name>      Engineer only: also load this tool from now on; repeat it or give a
                     comma list; each must be in sessions.engineer.extra_tools
  --model <name>     Engineer only: run this model from now on; it must be a model the
                     config names

Continues a gone session's conversation on its machine and in its worktree. Exits 1 when
the machine, the worktree or a free slot is missing, or when a --keep id is not a pending
message of the session. --clear-inbox deletes nothing: a cleared message keeps its row and
gets acked_at. It prints how many it acked, the oldest message time and the kept ids.
`;

/** `--keep 7,9`: comma separated message ids. */
const KeepIds = z
  .string()
  .regex(/^[1-9][0-9]*(,[1-9][0-9]*)*$/, "must be message ids separated by commas, such as 7,9")
  .transform((v) => v.split(",").map(Number));

const SESSIONS_USAGE = `usage: devd sessions [--all] [--json] [--cached]
       devd sessions --audit <session-id> [--json]
       devd sessions --buckets <session-id> [--json]

Checks each live session: a session whose process has ended is gone. Reads each session's usage from its
transcript. Prints each session with its state, exit reason (done, stop, wall-time or
blocked), idle time and whether a tool is running (tool_running; null when the machine's
process list cannot be read). The JSON of a blocked session also holds blocked_reason, the
text it gave to devd stuck. With the tracker key set,
it also applies the card moves that sessions stored; a move that fails stays stored.
TOKENS is the total of all four counts; CACHE is the cache reads alone.

--cached prints the stored state in the same shape and calls no machine, cloud or tailscale. A
machine that did not answer in 5 s keeps its stored state; its live sessions show
machine_reachable: false in the JSON and (unreachable) in the table.

An ended session (state gone) that a newer session of the same card and role replaced is
hidden. --all shows it. --json lists every row and marks such a row with superseded: true.
The store keeps the row, so its session id still works with resume and stop.

--audit <session-id> reads the session's transcript files on this machine and prints how
its token total is counted and what each rule leaves out. It changes nothing: it starts,
stops and refreshes no session and writes no store. Exits 1 when there is no transcript.

--buckets <session-id> reads the same files and prints the session's tokens per bucket: what
each turn did, decided by its first tool call. It changes nothing and opens no store. Exits 1
when there is no transcript.
`;

/** Opens what every session command needs; the caller closes the store. */
export function openSessionDeps(
  deps: CliDeps,
  command: string,
): Result<LifecycleDeps & GitDeps & { logger: Logger; transport?: Transport }, string> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return err(describeConfigError(config.error));
  const model = claudeModelOf(config.value);
  if (model === undefined)
    return err(
      `devd ${command}: set claude_model, the sessions' model, in ${join(home, "config.json")}`,
    );
  const store = Store.openIn(home, config.value, deps.clock, storeHooksOf(deps));
  if (!store.ok) return err(`devd ${command}: ${describeStoreError(store.error)}`);
  const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
  const size = machineSizeOf(deps);
  const standalone = standaloneLimits(config.value, store.value, size);
  const lockDir = join(home, "locks");
  const runner = deps.runner({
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
  });
  const { worker, ensure, transport } = machineDeps(config.value, {
    store: store.value,
    logger,
    home,
    deps,
  });
  const machineSet = config.value.machines;
  const git = deps.git({ clock: deps.clock, logger, env: definedEnv(deps.env) });
  const opened: LifecycleDeps & GitDeps = {
    ...(ensure === undefined ? {} : { ensure }),
    ...(machineSet === undefined || transport === undefined || worker === undefined
      ? {}
      : {
          relocate: createRelocator({
            machines: machineSet,
            transport,
            worker,
            git,
            version: deps.version ?? VERSION,
            worktreeRows: () => store.value.listWorktrees(),
            landedHeads: (row) => landedHeadsOf(store.value, config.value, row),
            cardText: (card, project) =>
              relocatedCardText(card, project, config.value, store.value, deps),
          }),
        }),
    report: (line: string) => deps.err(`${line}\n`),
    gitOn: (machine: string) => {
      const on = worktrees.runnerFor(machine, {
        git,
        transport,
        power: (m) => store.value.getMachinePower(m)?.state,
        record: (call) =>
          logger.log({ kind: "tick_call", beat: null, step: "git", call, elapsed_ms: 0 }),
      });
      return deps.reads === undefined ? on : deps.reads.git(machine, on);
    },
    store: store.value,
    runner,
    ...(worker === undefined
      ? {}
      : {
          runnerFor: (machine: string) =>
            runnerFor(machine, worker, runner, deps.clock, (ref) =>
              currentProbe(store.value, ref, machine),
            ),
        }),
    machines: config.value.machines,
    ...(config.value.machines === undefined
      ? {}
      : {
          reach: createReach({
            machines: config.value.machines,
            clock: deps.clock,
            logger,
            exec: deps.exec,
            cacheFile: join(home, "machine-reach.json"),
            listed: deps.cloud,
          }),
        }),
    bootMs: async (machine) => {
      if (machine === HQ) return localBootMs(deps.clock);
      if (transport === undefined) return null;
      const read = await transport.exec(machine, ["cat", "/proc/uptime"], {
        timeoutMs: BOOT_READ_MS,
      });
      return read.ok && read.value.exitCode === 0
        ? bootFromUptime(read.value.stdout, deps.clock.now())
        : null;
    },
    maxEngineers: config.value.maxEngineers,
    standalone,
    resumeRate: (role) => resumeRate(config.value, role),
    config: config.value,
    // HQ owns automatic recovery; a worker (a host with `hq`) does none.
    recoverSessions: config.value.hq === undefined,
    slots:
      deps.slotPorts === undefined
        ? undefined
        : createSlotLedger({
            env: deps.env,
            ports: deps.slotPorts(logger),
            defaultCap: () => ledgerCapOf(standaloneLimits(config.value, store.value, size)),
            hqSlots: config.value.engineer_slots,
          }),
    clock: deps.clock,
    lockDir,
    rolesDir: join(home, "roles"),
    refreshCard: (row) => refreshCardText(row, config.value, store.value, deps, command === "tick"),
    git,
    reopened: (row) => cardReopened(row, store.value),
    ledger: ledgerOf(deps, store.value),
    waitsDir: join(home, "waits"),
  };
  return ok({
    ...opened,
    logger,
    // The transport that reaches the configured machines; absent with no machines.
    ...(transport === undefined ? {} : { transport }),
    typeInto: async (row, text, onSubmitted, retryStagedPointer) => {
      const res = await typeIntoRow(
        deps,
        store.value,
        runnerOf(row, opened),
        row,
        [],
        [],
        text,
        onSubmitted,
        retryStagedPointer,
      );
      if (res === null) return null;
      return "refused" in res ? refusalText(res) : `${res.failed.step}: ${res.failed.detail}`;
    },
  });
}

/** True when the card has a recorded landing and its own stage shows it open again. */
export async function cardReopened(
  row: Pick<SessionRow, "card_id">,
  store: Store,
): Promise<boolean> {
  const card = cardRefSafe(row.card_id);
  if (!card.success) return false;
  return hasLanding(store, card.data) && reopenedStage(store, card.data);
}

/**
 * Refreshes the saved text of an Engineer's card from the tracker. A host without the key
 * has nothing to refresh and says nothing. Returns the warning line, or null.
 */
async function refreshCardText(
  row: SessionRow,
  config: Config,
  store: Store,
  deps: CliDeps,
  supervisor: boolean,
): Promise<string | null> {
  const card = cardRefSafe(row.card_id);
  if (!card.success) return null;
  const project = row.project ?? undefined;
  if (requiresCardEvidenceMembership(config, store, row.project, card.data)) {
    if (project === undefined || !requiresEvidenceMembership(config, project))
      return `the configured project no longer owns the saved tracker connection for ${card.data}`;
    return refreshTrackedEvidenceText(config, store, deps, project, card.data, supervisor);
  }
  const open = openConnection(config, project, deps.env, deps.tracker);
  if (!open.ok) return null;
  let warning: string | null = null;
  const read = await readCardText(store, open.value, card.data, {
    clock: deps.clock,
    warn: (line) => {
      warning = line;
    },
  });
  if (warning !== null) return warning;
  if (read.ok) return null;
  const reason = describeCardError(read.error).replace(/\r?\n/g, " ");
  return `could not read card ${card.data} from the tracker (${reason}); the saved card text, if any, is kept`;
}

async function refreshTrackedEvidenceText(
  config: Config,
  store: Store,
  deps: CliDeps,
  project: string,
  card: string,
  supervisor: boolean,
): Promise<string | null> {
  const auth = callerOf(callerEnv(deps.env), store);
  if (!auth.ok) return auth.error;
  const role = auth.value.kind === "session" ? store.getSession(auth.value.from)?.role : undefined;
  const home = devdHome(deps.env);
  const opened = openTlConnection(
    config,
    project,
    { ...deps.env, DEVD_ROLE: role },
    home,
    deps.tracker,
  );
  const open =
    supervisor &&
    auth.value.kind === "owner" &&
    !opened.ok &&
    opened.error.kind === "missing-api-key"
      ? openKeyFileConnection(config, project, home, deps.tracker)
      : opened;
  if (!open.ok) return describeCardError(open.error);
  const read = await readCard(open.value, card);
  if (!read.ok) return describeCardError(read.error);
  const { projectId: id, project: name, title, description } = read.value;
  const wrong = evidenceMembershipRefusal(config, card, project, open.value.name, {
    id,
    name,
  });
  if (wrong !== null) return wrong;
  const saved = store.getCardText(card, open.value.name);
  if (saved === null || saved.title !== title || saved.description !== description)
    store.saveCardText({
      card_id: card,
      connection: open.value.name,
      title,
      description,
      saved_at: deps.clock.now(),
    });
  return null;
}

/**
 * The card text a relocated resume sends: the saved copy when it has a title and a
 * description, else the tracker's. Fails with a message that names the card.
 */
export async function relocatedCardText(
  card: string,
  project: string | null,
  config: Config,
  store: Store,
  deps: Pick<CliDeps, "env" | "tracker">,
): Promise<Result<{ connection: string; title: string; description: string }, string>> {
  const saved = store.latestCardText(card);
  if (saved !== null && saved.title.trim() !== "" && saved.description.trim() !== "")
    return ok({
      connection: saved.connection,
      title: saved.title,
      description: saved.description,
    });
  const id = cardRefSafe(card);
  const open = id.success
    ? openConnection(config, project ?? undefined, deps.env, deps.tracker)
    : null;
  if (!id.success || open === null || !open.ok)
    return err(
      `card ${card} has no saved card text and the tracker cannot be read; nothing was started`,
    );
  const read = await readCardText(store, open.value, id.data);
  if (!read.ok)
    return err(
      `card ${card} has no saved card text and the tracker read failed (${describeCardError(read.error).replace(/\r?\n/g, " ")}); nothing was started`,
    );
  return ok({
    connection: open.value.name,
    title: read.value.title,
    description: read.value.description,
  });
}

/** Only variables that are set: a child process gets exactly these. */
function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

/** What `devd done` and `devd worktree` add to the session commands' deps. */
type GitDeps = { readonly git: GitRunner; readonly ledger: LandedLedger };

function warn(deps: CliDeps, command: string, warnings: readonly string[]): void {
  for (const w of warnings) deps.err(`devd ${command}: warning: ${w}\n`);
}

/**
 * Why `devd stop` is refused before it stops anything, or null. A TL or EM caller needs a
 * reason; `--retire` needs a reason and a TL.
 */
function stopRefusalOf(
  flags: { readonly reason?: string | undefined; readonly retire?: boolean | undefined },
  session: string,
  callerRole: string | undefined,
  store: Store,
): string | null {
  if (flags.reason === undefined && (callerRole === "tl" || isEmRole(callerRole)))
    return "a TL or EM must give --reason";
  if (flags.retire !== true) return null;
  if (flags.reason === undefined) return "--retire needs --reason";
  return findSession(store, session)?.role === "tl"
    ? null
    : "--retire applies to a TL session only";
}

/** `devd stop <session>`. */
export async function stopCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    { reason: { type: "string" }, retire: { type: "boolean" } },
    z.strictObject({
      reason: z.string().trim().min(1).optional(),
      retire: z.boolean().optional(),
    }),
    z.tuple([z.string().min(1)]),
  );
  if (!parsed.ok) {
    deps.err(`devd stop: ${parsed.error}\n${STOP_USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "stop");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    const caller = callerOf(deps.env, opened.value.store);
    const callerRow = caller.ok ? opened.value.store.getSession(caller.value.from) : null;
    const refusal = stopRefusalOf(
      parsed.value.flags,
      parsed.value.positionals[0],
      callerRow?.role,
      opened.value.store,
    );
    if (refusal !== null) {
      deps.err(`devd stop: ${refusal}\n`);
      return EXIT_USAGE;
    }
    const retire = parsed.value.flags.retire === true;
    const by = callerRow?.name;
    const actor = retire ? "devd" : caller.ok ? caller.value.from : undefined;
    const res = await stopSession(parsed.value.positionals[0], opened.value, by, actor);
    if (!res.ok) {
      deps.err(`devd stop: ${describeLifecycleError(res.error)}\n`);
      return EXIT_FAIL;
    }
    if (parsed.value.flags.reason !== undefined)
      opened.value.store.appendEvent("session.stop-reason", {
        session:
          findSession(opened.value.store, parsed.value.positionals[0])?.session_id ??
          parsed.value.positionals[0],
        actor: caller.ok ? caller.value.from : "unknown",
        reason: parsed.value.flags.reason,
      });
    warn(deps, "stop", res.value.warnings);
    deps.out(
      res.value.alreadyGone
        ? `${res.value.address} was already gone\n`
        : `stopped ${res.value.address}\n`,
    );
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}

/**
 * D4 for a session name: `eng:ABC-41` or `ver:ABC-41` with a bare tracker id becomes the name of
 * the card's key, or is refused when two workspaces read its team key. Other names stay as given.
 */
function keyedSessionName(session: string, store: Store, deps: CliDeps): Result<string, string> {
  const m = /^((?:\w+\/)?(?:eng|ver):)([A-Z][A-Z0-9]*-\d+)$/.exec(session);
  if (m === null) return ok(session);
  const loaded = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!loaded.ok) return ok(session);
  const config = loaded.value;
  if (!Object.keys(config.projects ?? {}).some((p) => projectNamespace(config, p) !== undefined))
    return ok(session);
  const found = resolveCardArg(config, store, deps, m[2] ?? "");
  return found.ok ? ok(`${m[1]}${found.value.key}`) : err(found.error);
}

/** False, with the failed checks printed, when the devd binary of HQ is not fit to resume. */
async function binaryOk(deps: CliDeps, logger: Logger): Promise<boolean> {
  const failures = await devdBinaryFailures(machineDepsOf(deps, logger));
  if (failures.length === 0) return true;
  const lines = failures.map((f) => `  ${f.check}: ${f.detail}\n    fix: ${f.fix}\n`);
  deps.err(`devd resume: refused, nothing was resumed:\n${lines.join("")}`);
  return false;
}

/** `devd resume <session> [--message <text>] [--clear-inbox [--keep <ids>]]`. */
export async function resumeCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    {
      message: { type: "string" },
      "clear-inbox": { type: "boolean" },
      keep: { type: "string" },
      override: { type: "boolean" },
      reason: { type: "string" },
      tool: { type: "string", multiple: true },
      model: { type: "string" },
    },
    z
      .strictObject({
        override: z.boolean().optional(),
        reason: z.string().trim().min(1).optional(),
        message: z.string().min(1).optional(),
        "clear-inbox": z.boolean().optional(),
        keep: KeepIds.optional(),
        tool: z.array(z.string().min(1)).optional(),
        model: z.string().min(1).optional(),
      })
      .refine((f) => f.keep === undefined || f["clear-inbox"] === true, {
        message: "--keep needs --clear-inbox",
      }),
    z.tuple([z.string().min(1)]),
  );
  if (!parsed.ok) {
    deps.err(`devd resume: ${parsed.error}\n${RESUME_USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "resume");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    const choice = resumeChoice(parsed.value.flags, deps, opened.value.store);
    if (!choice.ok) {
      deps.err(`devd resume: ${choice.error}\n`);
      return EXIT_USAGE;
    }
    const decision = decisionOf(parsed.value.flags, deps.env, opened.value.store);
    if (typeof decision === "string") {
      deps.err(`devd resume: ${decision}\n`);
      return EXIT_USAGE;
    }
    const named = keyedSessionName(parsed.value.positionals[0], opened.value.store, deps);
    if (!named.ok) {
      deps.err(`devd resume: ${named.error}\n`);
      return EXIT_USAGE;
    }
    const session = named.value;
    const row = findSession(opened.value.store, session);
    if (!(await publicResumeAllowed(deps, opened.value, row))) {
      deps.err("devd resume: run this Engineer resume on headquarters for admission\n");
      return EXIT_FAIL;
    }
    if (row !== null && row.machine === HQ && !(await binaryOk(deps, opened.value.logger))) {
      return EXIT_FAIL;
    }
    const lastStop = stopTextOf(opened.value.store, row?.session_id ?? session);
    const res = await resumeSession(
      {
        session,
        ...(decision === undefined ? {} : { override: decision }),
        message: parsed.value.flags.message,
        env: deps.env,
        clearInbox: parsed.value.flags["clear-inbox"] === true,
        ...(parsed.value.flags.keep === undefined ? {} : { keep: parsed.value.flags.keep }),
        ...(choice.value === null ? {} : { choice: choice.value }),
      },
      opened.value,
      row,
    );
    if (!res.ok) {
      deps.err(`devd resume: ${describeLifecycleError(res.error)}\n`);
      return EXIT_FAIL;
    }
    warn(deps, "resume", res.value.warnings);
    printLastStop(lastStop, deps);
    deps.out(`${res.value.address}\n`);
    printCleared(res.value.cleared, deps);
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}

async function publicResumeAllowed(deps: CliDeps, life: LifecycleDeps, row: SessionRow | null) {
  if (row?.role !== "engineer" || life.recoverSessions !== false) return true;
  const config = life.config ?? {};
  const card = cardRefSafe(row.card_id);
  if (!card.success || projectEvidence(config, row.project) !== undefined) return false;
  // The worker's own explicit list is a second opt-in: a confirmed HQ answer cannot widen it.
  if (!issueListed(config, row.project, card.data)) return false;
  if (life.store.latestSpecEvidenceAttempt(card.data) !== null) return false;
  const central = await workerLegacyAdmission(deps, life.store, row);
  if (central === "confirmed") return true;
  if (central === "refused") return false;
  if (central === "unavailable" && issueAllowlistConfigured(config, row.project)) return false;

  // An ordinary local session still needs its exact legacy approval.
  if (requiresCardEvidenceMembership(config, life.store, row.project, card.data)) return false;
  if (
    life.store.eventWhere(
      "worker.placed-by-headquarters",
      { session: row.session_id },
      "newest",
    ) !== null
  )
    return false;
  return life.store.specPassed(card.data);
}

/**
 * The tools and the model of `--tool` and `--model`, by spawn's rules: the config's allow
 * list and model set, then the caller. Null when neither flag chose anything.
 */
function resumeChoice(
  flags: { readonly tool?: string[] | undefined; readonly model?: string | undefined },
  deps: CliDeps,
  store: Store,
): Result<SpawnChoice | null, string> {
  if (flags.tool === undefined && flags.model === undefined) return ok(null);
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (!config.ok) return err(describeConfigError(config.error));
  const choice = spawnChoice(flags, config.value);
  if (!choice.ok) return choice;
  if (choice.value.extraTools === undefined && choice.value.model === undefined) return ok(null);
  const refused = choiceRefusal(choice.value, deps.env, store);
  return refused === null ? ok(choice.value) : err(refused);
}

function printCleared(c: import("../core/store.ts").ClearedInbox | null, deps: CliDeps): void {
  if (c !== null) {
    const oldest = c.oldest_at === null ? "none" : new Date(c.oldest_at).toISOString();
    const kept = c.kept.length === 0 ? "none" : c.kept.join(" ");
    deps.out(`cleared ${c.count} message(s), oldest ${oldest}, kept ${kept}\n`);
  }
}

/** The sum of the four token fields; null until the transcript has been read. */
function tokenTotal(row: SessionRow): number | null {
  let total = 0;
  for (const v of [
    row.input_tokens,
    row.cache_read_tokens,
    row.cache_creation_tokens,
    row.output_tokens,
  ]) {
    if (v === null) return null;
    total += v;
  }
  return total;
}

/** A running session quiet for at least this many seconds is flagged as quiet. */
const QUIET_AFTER_S = 180;

/** The IDLE cell: seconds up to 99 s, then minutes, then hours; `-` when unknown. */
function formatIdle(seconds: number | null): string {
  if (seconds === null) return "-";
  if (seconds <= 99) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

/** The most remote reads `devd sessions` has in flight at one time. */
const READ_LIMIT = 8;

/**
 * Reads every running row, at most READ_LIMIT at once. The answers come back in row order,
 * so the warnings and the values do not depend on which read finished first.
 */
async function readRunning<T>(
  rows: readonly SessionRow[],
  read: (row: SessionRow) => Promise<Result<T, SessionError>>,
): Promise<{ row: SessionRow; res: Result<T, SessionError> }[]> {
  const running = rows.filter((row) => row.status === "running");
  const answers: { row: SessionRow; res: Result<T, SessionError> }[] = [];
  let next = 0;
  const worker = async () => {
    for (let at = next++; at < running.length; at = next++) {
      const row = running[at];
      if (row !== undefined) answers[at] = { row, res: await read(row) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_LIMIT, running.length) }, worker));
  return answers;
}

/** How long each running session has been quiet, asked of the runner of its machine. */
async function idleTimes(
  rows: readonly SessionRow[],
  deps: LifecycleDeps,
  warnings: string[],
): Promise<Map<string, number>> {
  const idle = new Map<string, number>();
  for (const { row, res } of await readRunning(rows, (r) => runnerOf(r, deps).idle(refOf(r)))) {
    if (!res.ok)
      warnings.push(
        `${row.machine === HQ ? row.name : sessionAddress(row)}: ${describeSessionError(res.error)}`,
      );
    else if (res.value !== null) idle.set(row.session_id, res.value);
  }
  return idle;
}

/** Whether a tool runs in each running session, asked of the runner of its machine. */
async function toolReadings(
  rows: readonly SessionRow[],
  deps: LifecycleDeps,
  warnings: string[],
): Promise<Map<string, boolean>> {
  const readings = new Map<string, boolean>();
  for (const { row, res } of await readRunning(rows, (r) => runnerOf(r, deps).activity(refOf(r)))) {
    if (!res.ok)
      warnings.push(
        `${row.machine === HQ ? row.name : sessionAddress(row)}: ${describeSessionError(res.error)}`,
      );
    else if (res.value.tool_running !== null) readings.set(row.session_id, res.value.tool_running);
  }
  return readings;
}

/** The stored wait of a row and the whole minutes left of it (0 once the length has passed), or null. */
export function waitOf(
  row: SessionRow,
  now: number,
): { reason: string; minutes_left: number } | null {
  if (row.wait_reason == null || row.wait_started_at == null || row.wait_minutes == null)
    return null;
  const left = row.wait_started_at + row.wait_minutes * 60_000 - now;
  return { reason: row.wait_reason, minutes_left: Math.max(0, Math.ceil(left / 60_000)) };
}

/** An age as "45m", "2h" or "1h 30m". */
export function ownerWaitAge(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 60)}h ${rest}m`;
}

/** The first 60 characters of an owner message, with each line break as a space, for a wait line. */
export function ownerWaitText(text: string): string {
  return text.slice(0, 60).replace(/\s+/g, " ");
}

/** The "waiting on owner" line of the oldest open owner message that names the row's card, or null. */
export function ownerWaitOf(store: Store, row: SessionRow, now: number): string | null {
  if (row.card_id == null || row.status === "gone") return null;
  const m = store.openOwnerMessages().find((x) => x.card_id === row.card_id);
  if (m === undefined) return null;
  return `waiting on owner: ${ownerWaitText(m.text)}, ${ownerWaitAge(now - m.created_at)}`;
}

/**
 * One session as `devd sessions` prints it; the JSON and the table hold the same values.
 * `blockedReason` is the text of a blocked session's block, else null.
 */
function line(
  row: SessionRow,
  blockedReason: string | null,
  idleS: number | null = null,
  toolRunning: boolean | null = null,
  superseded = false,
  reachable = true,
  now = 0,
  ownerWait: string | null = null,
  stopText: string | null = null,
  restarted = false,
) {
  return {
    wait: waitOf(row, now),
    owner_wait: ownerWait,
    ...(reachable ? {} : { machine_reachable: false }),
    name: row.name,
    state: row.status,
    exit_reason: row.exit_reason,
    ...(row.exit_reason === null && restarted ? { end_text: "machine restarted" } : {}),
    blocked_reason: blockedReason,
    address: sessionAddress(row),
    session_id: row.session_id,
    role: displayRole(row),
    card_id: row.card_id,
    project: row.project,
    machine: row.machine,
    cwd: row.cwd,
    started_at: row.started_at,
    resumed_at: row.resumed_at,
    stop_actor: row.stop_actor ?? null,
    // A typed `--reason` wins; else the reason a tick rule recorded (never the bare word `stop`).
    stop_reason:
      row.exit_reason === "stop"
        ? (stopText ??
          (row.stop_reason != null && row.stop_reason !== "stop" ? row.stop_reason : null))
        : null,
    idle_s: idleS,
    // True when a running session ended its turn and waits at its prompt (the Stop hook set it).
    idle: row.status === "running" && row.idle_since != null,
    tester: row.tester === true,
    launch_model: row.launch_model ?? null,
    auto_resumes: row.auto_resumes,
    tool_running: toolRunning,
    superseded,
    quiet: row.status === "running" && idleS !== null && idleS >= QUIET_AFTER_S,
    tokens: {
      input: row.input_tokens,
      cache_read: row.cache_read_tokens,
      cache_creation: row.cache_creation_tokens,
      output: row.output_tokens,
      total: tokenTotal(row),
    },
  };
}

/**
 * The session ids of ended rows that a newer row of the same card and role replaced. A live
 * row is never superseded. Of equal start times the later row in the list is the newer.
 */
function supersededIds(rows: readonly SessionRow[]): Set<string> {
  const out = new Set<string>();
  rows.forEach((row, i) => {
    if (row.status !== "gone" || row.card_id === null) return;
    const replaced = rows.some(
      (other, j) =>
        other.card_id === row.card_id &&
        displayRole(other) === displayRole(row) &&
        (other.started_at > row.started_at || (other.started_at === row.started_at && j > i)),
    );
    if (replaced) out.add(row.session_id);
  });
  return out;
}

/** True when a gone session's machine restarted after its last activity. */
function restartedOf(store: Store, row: SessionRow): boolean {
  return store
    .eventsOfKind("session.machine-restarted")
    .some(
      (e) =>
        e.data.session === row.session_id && e.data.since === (row.resumed_at ?? row.started_at),
    );
}

/** The text of the newest `session.stop-reason` event of the session, else null. */
function stopTextOf(store: Store, sessionId: string): string | null {
  const events = store.eventsOfKind("session.stop-reason");
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.data.session === sessionId && typeof e.data.reason === "string") return e.data.reason;
  }
  return null;
}

function printLastStop(text: string | null, deps: CliDeps): void {
  if (text !== null) deps.out(`last stop: ${text}\n`);
}

const STOP_CELL_MAX = 80;

/** The time `devd sessions` allows one uptime read on a worker. */
const BOOT_READ_MS = 10_000;

function reasonCell(r: ReturnType<typeof line>): string {
  if (r.exit_reason === "stop" && r.stop_reason !== null)
    return `stop: ${r.stop_reason.slice(0, STOP_CELL_MAX)}`;
  return r.exit_reason ?? ("end_text" in r ? r.end_text : "-");
}

function table(rows: readonly ReturnType<typeof line>[]): string {
  const waits = rows.flatMap((r) =>
    r.wait === null ? [] : [`${r.name} waits: ${r.wait.reason} (${r.wait.minutes_left}m left)`],
  );
  const cells = [
    ["NAME", "ROLE", "STATE", "REASON", "MACHINE", "IDLE", "TOOL", "TOKENS", "CACHE", "SESSION"],
    ...rows.map((r) => [
      r.name,
      r.role,
      r.machine_reachable === false
        ? `${r.state} (unreachable)`
        : r.quiet
          ? `${r.state} (quiet)`
          : r.state,
      reasonCell(r),
      r.machine,
      formatIdle(r.idle_s),
      r.tool_running === null ? "-" : r.tool_running ? "yes" : "no",
      r.tokens.total === null ? "-" : String(r.tokens.total),
      r.tokens.cache_read === null ? "-" : String(r.tokens.cache_read),
      r.session_id,
    ]),
  ];
  const widths = cells[0]?.map((_, i) => Math.max(...cells.map((c) => c[i]?.length ?? 0))) ?? [];
  const ownerWaits = rows.flatMap((r) =>
    r.owner_wait === null ? [] : [`${r.name} ${r.owner_wait}`],
  );
  return [
    ...cells.map((c) =>
      c.map((v, i) => (i === c.length - 1 ? v : v.padEnd(widths[i] ?? 0))).join("  "),
    ),
    ...waits,
    ...ownerWaits,
  ].join("\n");
}

/**
 * Projects the stored card stages: with the tracker key, sends each stage the tracker lacks; on a
 * worker, sends each stage HQ lacks to HQ, which projects it. A failed send stays for the next pass.
 */
export async function projectStages(
  deps: CliDeps,
  store: Store,
  command: string,
  readTracker?: TrackerFactory,
): Promise<void> {
  const hq = hqStagesOf(deps);
  if (hq !== null) {
    for (const { card, connection } of cardsToProject(store))
      await sendStageToHq(store, hq, connection, card, "retry");
    return;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return;
  let env = deps.env;
  const wanted = [...cardsToProject(store), ...cardsToObserve(store, deps.clock.now())];
  for (const { connection } of wanted) {
    env = { ...env, ...tlConnectionEnvFor(config.value, connection, deps.env, home) };
  }
  const moves = await applyStageProjections({
    store,
    clock: deps.clock,
    logger: new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock),
    config: config.value,
    env,
    factory: deps.tracker,
    ...(readTracker === undefined ? {} : { readFactory: readTracker }),
  });
  warn(deps, command, moves);
}

/** A session id is one path segment: it names the transcript file. */
const AuditId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "must be a session id");

const STORED_SQL = `SELECT input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens
  FROM sessions WHERE session_id = ?`;

const StoredRow = z.object({
  input_tokens: z.number().int().nullable(),
  cache_read_tokens: z.number().int().nullable(),
  cache_creation_tokens: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
});

/**
 * The session row's four stored counts: `ok(null)` when there is no store, no row or no
 * reading yet; an error text when the store cannot be read. The store is read in place
 * through a read-only connection, so SQLite's own locking gives a consistent view even
 * while a devd process writes. Its main file is never written. When no process has the
 * store open, SQLite can leave empty `-wal` and `-shm` files beside it, as the store's
 * own read-only version check does.
 */
function storedTokens(deps: CliDeps, sessionId: string): Result<TokenSet | null, string> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const path = (config.ok ? config.value.db_path : undefined) ?? join(home, "devd.db");
  if (!existsSync(path)) return ok(null);
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    db.run("PRAGMA busy_timeout = 5000");
    const parsed = StoredRow.safeParse(db.query(STORED_SQL).get(sessionId));
    return ok(parsed.success ? tokenSet(parsed.data) : null);
  } catch (e) {
    return err(e instanceof Error ? e.message : String(e));
  } finally {
    db?.close();
  }
}

function tokenSet(v: z.infer<typeof StoredRow>): TokenSet | null {
  if (
    v.input_tokens === null ||
    v.cache_read_tokens === null ||
    v.cache_creation_tokens === null ||
    v.output_tokens === null
  )
    return null;
  return {
    input: v.input_tokens,
    cache_read: v.cache_read_tokens,
    cache_creation: v.cache_creation_tokens,
    output: v.output_tokens,
    total: v.input_tokens + v.cache_read_tokens + v.cache_creation_tokens + v.output_tokens,
  };
}

const AUX_NOTE =
  "Claude Code's auxiliary calls are in no transcript file, so no figure here counts them.";

function tokenLine(name: string, t: TokenSet): string {
  return `${name.padEnd(24)} input ${t.input}  cache_read ${t.cache_read}  cache_creation ${t.cache_creation}  output ${t.output}  total ${t.total}`;
}

function auditText(
  report: TranscriptAudit & { file: string; stored?: TokenSet; stored_minus_counted?: TokenSet },
): string {
  const out = [
    `file ${report.file}`,
    `lines ${report.lines}`,
    `torn_lines ${report.torn_lines}`,
    `assistant_entries ${report.assistant_entries}`,
    `messages ${report.messages}`,
    `unnamed_entries ${report.unnamed_entries}`,
    `sidechain_entries ${report.sidechain_entries}`,
    `duplicate_ids_with_different_usage ${report.duplicate_ids_with_different_usage}`,
    "files",
    ...report.files.map((f) => `  ${f.path}  messages ${f.messages}`),
    tokenLine("counted", report.counted),
    tokenLine("main_only", report.main_only),
    tokenLine("sidechain_and_subagent", report.sidechain_and_subagent),
    tokenLine("entry_sum", report.entry_sum),
  ];
  if (report.stored !== undefined) out.push(tokenLine("stored", report.stored));
  if (report.stored_minus_counted !== undefined)
    out.push(tokenLine("stored_minus_counted", report.stored_minus_counted));
  out.push(AUX_NOTE);
  return `${out.join("\n")}\n`;
}

/** `devd sessions --audit <id>`: reads one transcript and reports; writes nothing. */
function auditCommand(sessionId: string, json: boolean, deps: CliDeps): number {
  const id = AuditId.safeParse(sessionId);
  if (!id.success) {
    deps.err(`devd sessions: --audit ${z.prettifyError(id.error)}\n${SESSIONS_USAGE}`);
    return EXIT_USAGE;
  }
  let files: ReturnType<typeof readSessionTranscript>;
  try {
    files = readSessionTranscript(claudeProjectsDir(deps.env), id.data);
  } catch (e) {
    deps.err(`devd sessions: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  }
  const main = files?.[0];
  if (files === null || main === undefined) {
    deps.err(`devd sessions: no transcript for ${id.data}\n`);
    return EXIT_FAIL;
  }
  const audit = auditTranscript(files);
  const read = storedTokens(deps, id.data);
  if (!read.ok)
    deps.err(`devd sessions: warning: could not read the stored figures: ${read.error}\n`);
  const stored = read.ok ? read.value : null;
  const report = {
    file: main.path,
    ...audit,
    ...(stored === null
      ? {}
      : {
          stored,
          stored_minus_counted: {
            input: stored.input - audit.counted.input,
            cache_read: stored.cache_read - audit.counted.cache_read,
            cache_creation: stored.cache_creation - audit.counted.cache_creation,
            output: stored.output - audit.counted.output,
            total: stored.total - audit.counted.total,
          },
        }),
  };
  deps.out(json ? `${JSON.stringify(report, null, 2)}\n` : auditText(report));
  return EXIT_OK;
}

const BUCKET_LIMIT =
  "A turn's tokens are the whole context it re-reads plus its output, not the cost of the command it issued. A bucket says which commands the turns were spent on, not what those commands cost.";

function bucketsText(report: BucketReport): string {
  const rows = [
    ["BUCKET", "TURNS", "INPUT", "CACHE_READ", "CACHE_CREATION", "OUTPUT"],
    ...BUCKET_NAMES.map((n) => {
      const b = report.buckets[n];
      return [
        n,
        b.turns,
        b.input_tokens,
        b.cache_read_tokens,
        b.cache_creation_tokens,
        b.output_tokens,
      ].map(String);
    }),
  ];
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((r) => r[i]?.length ?? 0)));
  const out = rows.map((r) => r.map((v, i) => v.padStart(widths[i] ?? 0)).join("  "));
  out.push("", BUCKET_LIMIT, "", "other_commands (turns, tokens)");
  if (report.other_commands.length === 0) out.push("  none");
  for (const c of report.other_commands) out.push(`  ${c.command}  ${c.turns}  ${c.tokens}`);
  return `${out.join("\n")}\n`;
}

/** `devd sessions --buckets <id>`: reads one transcript and reports; writes nothing. */
function bucketsCommand(sessionId: string, json: boolean, deps: CliDeps): number {
  const id = AuditId.safeParse(sessionId);
  if (!id.success) {
    deps.err(`devd sessions: --buckets ${z.prettifyError(id.error)}\n${SESSIONS_USAGE}`);
    return EXIT_USAGE;
  }
  let files: ReturnType<typeof readSessionTranscript>;
  try {
    files = readSessionTranscript(claudeProjectsDir(deps.env), id.data);
  } catch (e) {
    deps.err(`devd sessions: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_FAIL;
  }
  if (files === null) {
    deps.err(`devd sessions: no transcript for ${id.data}\n`);
    return EXIT_FAIL;
  }
  const report = bucketsOfFiles(files);
  deps.out(
    json ? `${JSON.stringify({ ...report, limit: BUCKET_LIMIT }, null, 2)}\n` : bucketsText(report),
  );
  return EXIT_OK;
}

function printLines(
  lines: readonly ReturnType<typeof line>[],
  flags: { readonly json?: boolean | undefined; readonly all?: boolean | undefined },
  deps: CliDeps,
): void {
  deps.out(
    flags.json === true
      ? `${JSON.stringify({ sessions: lines }, null, 2)}\n`
      : `${table(flags.all === true ? lines : lines.filter((l) => !l.superseded))}\n`,
  );
}

/** `devd sessions [--all] [--json]` or `devd sessions --audit <session-id> [--json]`. */
export async function sessionsCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(
    args,
    {
      json: { type: "boolean" },
      all: { type: "boolean" },
      cached: { type: "boolean" },
      audit: { type: "string" },
      buckets: { type: "string" },
    },
    z.strictObject({
      json: z.boolean().optional(),
      all: z.boolean().optional(),
      cached: z.boolean().optional(),
      audit: z.string().optional(),
      buckets: z.string().optional(),
    }),
  );
  if (!flags.ok) {
    deps.err(`devd sessions: ${flags.error}\n${SESSIONS_USAGE}`);
    return EXIT_USAGE;
  }
  if (flags.value.buckets !== undefined)
    return bucketsCommand(flags.value.buckets, flags.value.json === true, deps);
  if (flags.value.audit !== undefined)
    return auditCommand(flags.value.audit, flags.value.json === true, deps);
  const opened = openSessionDeps(deps, "sessions");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    if (flags.value.cached === true) {
      // The stored state only: no cloud, tailscale or ssh call, and no store write.
      const rows = opened.value.store.listSessions();
      const replaced = supersededIds(rows);
      const lines = rows.map((row) =>
        line(
          row,
          opened.value.store.blockedReason(row.session_id),
          null,
          null,
          replaced.has(row.session_id),
          true,
          deps.clock.now(),
          ownerWaitOf(opened.value.store, row, deps.clock.now()),
          stopTextOf(opened.value.store, row.session_id),
          restartedOf(opened.value.store, row),
        ),
      );
      printLines(lines, flags.value, deps);
      return EXIT_OK;
    }
    const res = await refreshSessions(opened.value, deps.env, { skipFinalUsage: true });
    if (!res.ok) {
      deps.err(`devd sessions: ${describeLifecycleError(res.error)}\n`);
      return EXIT_FAIL;
    }
    warn(deps, "sessions", res.value.warnings);
    await projectStages(deps, opened.value.store, "sessions");
    // A machine that did not answer is not asked again for idle times or tools.
    const answering = res.value.rows.filter(
      (r) => !(res.value.unreachable ?? []).includes(r.machine),
    );
    const idle: string[] = [];
    const idles = await idleTimes(answering, opened.value, idle);
    warn(deps, "sessions", idle);
    const tools: string[] = [];
    const running = await toolReadings(answering, opened.value, tools);
    warn(deps, "sessions", tools);
    const replaced = supersededIds(res.value.rows);
    const down = new Set(res.value.unreachable ?? []);
    const lines = res.value.rows.map((row) =>
      line(
        row,
        opened.value.store.blockedReason(row.session_id),
        idles.get(row.session_id) ?? null,
        running.get(row.session_id) ?? null,
        replaced.has(row.session_id),
        row.status === "gone" || !down.has(row.machine),
        deps.clock.now(),
        ownerWaitOf(opened.value.store, row, deps.clock.now()),
        stopTextOf(opened.value.store, row.session_id),
        restartedOf(opened.value.store, row),
      ),
    );
    printLines(lines, flags.value, deps);
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}
