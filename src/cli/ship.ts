import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  loadRepoConfig,
  repoConfigPath,
} from "../core/config.ts";
import { clockDeadline } from "../core/deadline.ts";
import { CardRef } from "../core/ids.ts";
import { JsonlFileLogger, type Logger } from "../core/log.ts";
import { formatRefusal } from "../core/refusal.ts";
import { repoCommandEnv } from "../core/repo-command-env.ts";
import { selectRepository } from "../core/repositories.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { fallbackReviewer } from "../gates/review/fallback.ts";
import type { ReviewLedger } from "../gates/review/gate.ts";
import { CODEX_ENGINEER_VARIABLE } from "../sessions/runner.ts";
import { rerunFailedCi } from "../ship/ci-rerun.ts";
import { followShip } from "../ship/follow.ts";
import { SHIP_DEADLINE_MS, type ShipDeps, type ShipOutcome, shipCard } from "../ship/ship.ts";
import { describeCardError, openCardAccess } from "../trackers/cards.ts";
import type { GitRunner } from "../vcs/git.ts";
import { parseCommand } from "./args.ts";
import { publishBeforeCodexGate } from "./codex-engineer-gate.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE, noticeOf, reportFailure } from "./deps.ts";
import { describeHqError, hqCallOf } from "./hq-call.ts";
import type { ReviewSettings } from "./hq-ops.ts";
import {
  eventsOf,
  hqStagesOf,
  incidentsOf,
  ledgerOf,
  reviewLedgerOf,
  reviewModelOf,
  reviewSettingsOf,
  reviewSlotsOf,
  storeHooksOf,
} from "./ledger-of.ts";
import { sessionProject } from "./session-project.ts";
import {
  DETACHED_VARIABLE,
  detachedVerify,
  LOG_VARIABLE,
  loggedVerify,
  shouldDetach,
  UNIT_TOOL,
} from "./verify-detach.ts";

const USAGE = `usage: devd ship <card> [--project <name>] [--repo <dir>] [--follow] [--timeout <seconds>]

Moves the card one step towards landing and prints one outcome:
  rebased            the default branch moved; run devd verify again, then ship again
  pr-open            the PR is open; call again to follow its checks
  ci-pending         the PR waits for its checks (all checks of the commit when ship_checks is empty,
                     up to 3 minutes for a late one to register); call again later
  merged             the card has landed
  refused <reason>   nothing can move until the reason is fixed

  --repo <dir>   a directory in the card's worktree (default: the current directory)
  --timeout <seconds>  budget per step, from 1 to 3600 seconds (default: 30, or the repo command time with a pre-push hook)
  --rerun-ci     rerun the failed CI checks of the commit this card shipped, once per commit;
                 needs --cause "<text>" that names why the failure is not the change's
  --follow       repeat the step until the outcome is merged or refused. Wait 15 s between
                 ci-pending steps; stop after the same ci-pending for 20 minutes. Retry a timed-out
                 refusal twice, after 60 s and 120 s. Stop at
                 rebased: run devd verify again, then ship again; ship asks for a review
                 only when it refuses with no-review-pass. Print the last outcome only.

Inside a devd session (no tracker key), the saved card text is used and card moves are
stored for devd sessions to apply.

exit codes: 0 rebased, pr-open, ci-pending or merged; 1 refused; 2 usage
`;

const Flags = z.strictObject({
  project: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  follow: z.boolean().optional(),
  "rerun-ci": z.boolean().optional(),
  cause: z.string().optional(),
  timeout: z.coerce.number().int().min(1).max(3600).optional(),
});

/** The longest a call with no `--timeout` may take, for a repo whose push runs a hook. */
const HOOK_DEADLINE_MAX_MS = 3_600_000;

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The time of one ship call. A given `--timeout` is used as it is. Without it, a repo whose
 * pre-push hook can run gets the repo's `command_timeout_ms` (the hook runs the repo's own
 * commands), at most one hour; any other repo gets the 90 s default.
 */
export async function shipDeadlineMs(
  git: GitRunner,
  cwd: string,
  timeout: number | undefined,
): Promise<number> {
  if (timeout !== undefined) return timeout * 1000;
  const text = async (args: readonly string[]): Promise<string | null> => {
    const res = await git({
      cwd,
      args: ["rev-parse", ...args],
      timeoutMs: SHIP_DEADLINE_MS,
      // The hook of the repo, not the entry of devd: no hook there keeps the short limit.
      plain: true,
    });
    return res.ok && res.value.exitCode === 0 ? res.value.stdout.trim() : null;
  };
  // `--git-path` follows `core.hooksPath`.
  const hook = await text(["--path-format=absolute", "--git-path", "hooks/pre-push"]);
  if (hook === null || !isExecutableFile(hook)) return SHIP_DEADLINE_MS;
  const root = await text(["--show-toplevel"]);
  const common = await text(["--path-format=absolute", "--git-common-dir"]);
  if (root === null || common === null) return SHIP_DEADLINE_MS;
  const config = loadRepoConfig(repoConfigPath(root, common));
  if (!config.ok) return SHIP_DEADLINE_MS;
  return Math.min(config.value.command_timeout_ms, HOOK_DEADLINE_MAX_MS);
}

/** Only variables that are set, and no session `TMPDIR`: a child process gets exactly these. */
export function shipCommandEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return repoCommandEnv(env);
}

export function outcomeLine(outcome: ShipOutcome): string {
  if (outcome.kind === "held") return `held ${outcome.reason}: ${outcome.detail}`;
  return outcome.kind === "refused" ? `refused ${formatRefusal(outcome.refusal)}` : outcome.kind;
}

/** The reviewer that scores the landed card, when the command has one. */
export function judgeOf(
  deps: Pick<CliDeps, "judge" | "clock">,
  logger: Logger,
  settings: ReviewSettings | null,
) {
  const factory = deps.judge;
  if (factory === undefined || settings === null) return {};
  const name = reviewModelOf(settings);
  return {
    judge: {
      model: name,
      make: () =>
        fallbackReviewer("default", reviewSlotsOf(settings), factory, {
          clock: deps.clock,
          logger,
        }),
    },
  };
}

/**
 * The review settings of the judge, read before any ship step so a failed read moves
 * nothing. Null for a command with no judge: it reads no settings.
 */
function judgeSettings(
  deps: CliDeps,
  config: Config,
  card: string,
  project?: string,
): Promise<Result<ReviewSettings | null, string>> {
  return deps.judge === undefined
    ? Promise.resolve(ok(null))
    : reviewSettingsOf(deps, config, "default", project, card);
}

/** The project entry `openConnection` chose: the named one, or the only one with a connection. */
function selectedProject(config: Config, project: string | undefined, connection: string) {
  return Object.entries(config.projects ?? {}).find(([name, p]) =>
    project === undefined ? p.connection === connection : name === project,
  );
}

export function shipRepository(
  config: Config,
  project: string | undefined,
  connection: string,
  store: Store,
  card: string,
  cwd: string,
): Result<
  {
    repo: string;
    project?: string;
    repositoryPath?: string;
    repos?: Record<string, string>;
    repoKey?: string;
  },
  string
> {
  const selected = selectedProject(config, project, connection);
  if (selected === undefined) return ok({ repo: cwd });
  const [name] = selected;
  // A card of several repositories ships from any of its worktrees: the ship itself checks
  // that `cwd` is one of them. The card's landing names its first repo.
  const keys = store.cardRepos(card);
  if (keys.length > 1) {
    const repos: Record<string, string> = {};
    for (const key of keys) {
      const repository = selectRepository(config, name, key);
      if (!repository.ok) return repository;
      repos[key] = repository.value.path;
    }
    return ok({
      repo: repos[keys[0] ?? ""] ?? cwd,
      repos,
      project: name,
      ...(keys[0] === undefined ? {} : { repoKey: keys[0] }),
    });
  }
  const repository = selectRepository(
    config,
    name,
    store.newestEngineerSession(card, true)?.repo_key,
  );
  if (!repository.ok) return repository;
  return ok({
    repo: repository.value.path,
    project: name,
    ...(repository.value.key === undefined ? {} : { repoKey: repository.value.key }),
    // A project's `repo` is always an absolute checkout path, so it can own a worktree.
    repositoryPath: repository.value.path,
  });
}

const hqStagesFor = (deps: CliDeps): Pick<ShipDeps, "hqStages"> => {
  const hq = hqStagesOf(deps);
  return hq === null ? {} : { hqStages: hq };
};

/** On a worker, the unacked-parent-message question goes to HQ through the inbox call. */
export function parentUnackedOf(deps: CliDeps): Pick<ShipDeps, "parentUnacked"> {
  const hq = hqCallOf(deps);
  if (hq === null) return {};
  return {
    parentUnacked: async (timeoutMs) => {
      const res = await hq(["inbox", "--json", "--from-parent", "--peek"], { timeoutMs });
      if (!res.ok) return err(describeHqError(res.error));
      if (res.value.exitCode !== 0) return err(res.value.stderr.trim() || "inbox failed");
      try {
        const body: unknown = JSON.parse(res.value.stdout);
        const rows = z
          .object({ messages: z.array(z.object({ from_parent: z.boolean() }).loose()) })
          .parse(body).messages;
        return ok(rows.some((m) => m.from_parent === true));
      } catch {
        return err("the inbox answer is unreadable or has no from_parent flag; update HQ");
      }
    },
  };
}

/** One line per waived finding of the card. A failed lookup is warned about, not hidden. */
async function waiverLines(
  card: string,
  ledger: ReviewLedger,
  warn: (line: string) => void,
): Promise<string> {
  try {
    const rows = await ledger.findingWaiversForCard(card);
    return rows.map((w) => `waived ${w.finding_id} (${w.by}): ${w.reason}\n`).join("");
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    warn(`devd ship: warning: could not read the waivers of ${card}: ${why}\n`);
    return "";
  }
}

/**
 * `devd ship <card>`: one step of landing the card, by code. Repeat the call until it
 * prints `merged`; each step uses the selected timeout (see `shipDeadlineMs`). `--follow` repeats it.
 */
export async function shipCommand(
  args: readonly string[],
  deps: CliDeps,
  remote?: Required<Pick<ShipDeps, "verification" | "repositoryLock">>,
): Promise<number> {
  const parsed = parseCommand(
    args,
    {
      project: { type: "string" },
      repo: { type: "string" },
      follow: { type: "boolean" },
      "rerun-ci": { type: "boolean" },
      cause: { type: "string" },
      timeout: { type: "string" },
    },
    Flags,
    z.tuple([CardRef]),
  );
  if (!parsed.ok) {
    deps.err(`devd ship: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [card] = parsed.value.positionals;
  const { "rerun-ci": rerun, cause } = parsed.value.flags;
  if (rerun !== true && cause !== undefined) {
    deps.err(`devd ship: --cause goes with --rerun-ci\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (rerun === true) return rerunCi(deps, card, parsed.value.flags);
  if (remote === undefined && deps.env[CODEX_ENGINEER_VARIABLE] !== "1") {
    const inner = innerShip(card, parsed.value.flags, deps);
    if (inner !== null) return inner;
    if (shouldDetach(deps) && deps.which(UNIT_TOOL, deps.env.PATH ?? "") !== null)
      return shipCheckout(deps, card, parsed.value.flags, remote, () =>
        detachShip(args, card, deps),
      );
  }
  if (remote === undefined && deps.env[CODEX_ENGINEER_VARIABLE] === "1")
    return publishCodexShip(deps, card, parsed.value.flags);
  return shipCheckout(deps, card, parsed.value.flags, remote);
}

/** The run inside the unit: its output goes to the log of the outer call; null when this is not it. */
function innerShip(
  card: string,
  flags: z.infer<typeof Flags>,
  deps: CliDeps,
): Promise<number> | null {
  const logFile = deps.env[LOG_VARIABLE];
  if (logFile === undefined || logFile === "" || deps.env[DETACHED_VARIABLE] !== "1") return null;
  return loggedVerify(logFile, deps, (inner) =>
    shipCheckout({ ...inner, env: { ...inner.env, [LOG_VARIABLE]: "" } }, card, flags, undefined),
  );
}

/** Runs this ship again in its own unit, so the stop of the waiting session cannot kill it. */
async function detachShip(args: readonly string[], card: string, deps: CliDeps): Promise<number> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  const logPath = config.ok
    ? (config.value.log_path ?? join(home, "devd.log"))
    : join(home, "devd.log");
  const logger = new JsonlFileLogger(logPath, deps.clock);
  return detachedVerify(args, card, home, deps, logger, "ship");
}

/** `devd ship <card> --rerun-ci --cause <text>`: one rerun of the failed checks of the shipped commit. */
async function rerunCi(
  deps: CliDeps,
  card: string,
  { repo, timeout, cause }: z.infer<typeof Flags>,
): Promise<number> {
  const blank = (cause ?? "").trim() === "";
  if (blank) {
    deps.err("devd ship: refused --rerun-ci needs a --cause that is not blank\n");
    return EXIT_FAIL;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock, storeHooksOf(deps));
  if (!store.ok) {
    deps.err(`devd ship: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
    const cwd = repo === undefined ? deps.cwd : isAbsolute(repo) ? repo : resolve(deps.cwd, repo);
    const host = deps.codeHost({
      clock: deps.clock,
      logger,
      env: shipCommandEnv(deps.env),
      cwd,
      timeoutMs: () => (timeout ?? 30) * 1000,
    });
    const outcome = await rerunFailedCi(store.value, host, {
      card,
      cause: cause ?? "",
      lockDir: join(home, "locks"),
      clock: deps.clock,
    });
    if (outcome.kind === "refused") {
      deps.err(`devd ship: refused ${outcome.reason}\n`);
      return EXIT_FAIL;
    }
    deps.out(`rerun ${outcome.checks.join(", ")} on ${outcome.commit}\n`);
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}

function publishCodexShip(
  deps: CliDeps,
  card: string,
  { project, repo, follow, timeout }: z.infer<typeof Flags>,
): Promise<number> | number {
  if (project !== undefined || repo !== undefined) {
    deps.err("devd ship: the worker uses the project and repository of its assignment\n");
    return EXIT_USAGE;
  }
  return publishBeforeCodexGate(deps, card, {
    ship: { follow: follow === true, ...(timeout === undefined ? {} : { timeout }) },
  });
}

/** What the release rule of a red base needs on this machine: the environment and its time limit. */
/** On a worker, the incidents of HQ for the main-red hold; nothing on HQ. */
function incidentsFor(deps: CliDeps, store: Store): Pick<ShipDeps, "incidents"> {
  return hqCallOf(deps) === null ? {} : { incidents: incidentsOf(deps, store) };
}

function baseRedOf(
  env: Readonly<Record<string, string>>,
  config: Config,
): NonNullable<ShipDeps["baseRed"]> {
  return { env, timeoutMs: (config.tick?.base_red_timeout_seconds ?? 600) * 1000 };
}

async function shipCheckout(
  deps: CliDeps,
  card: string,
  { project, repo, follow, timeout }: z.infer<typeof Flags>,
  remote?: Required<Pick<ShipDeps, "verification" | "repositoryLock">>,
  detach?: () => Promise<number>,
): Promise<number> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const resolvedProject = sessionProject(config.value, home, deps, project);
  if (resolvedProject.error !== undefined) {
    deps.err(`devd ship: ${resolvedProject.error}\n`);
    return EXIT_USAGE;
  }
  const open = openCardAccess(config.value, resolvedProject.project, deps.env, deps.tracker);
  if (!open.ok) {
    deps.err(`devd ship: ${describeCardError(open.error)}\n`);
    return EXIT_USAGE;
  }
  const settings = await judgeSettings(deps, config.value, card, resolvedProject.project);
  if (!settings.ok) {
    deps.err(`devd ship: cannot read review settings: ${settings.error}\n`);
    return EXIT_FAIL;
  }
  const store = Store.openIn(home, config.value, deps.clock, storeHooksOf(deps));
  if (!store.ok) {
    deps.err(`devd ship: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
  const env = shipCommandEnv(deps.env);
  const cwd = repo === undefined ? deps.cwd : isAbsolute(repo) ? repo : resolve(deps.cwd, repo);

  try {
    if (detach !== undefined) return await detach();
    const repository = shipRepository(
      config.value,
      resolvedProject.project,
      open.value.name,
      store.value,
      card,
      cwd,
    );
    if (!repository.ok) {
      deps.err(`devd ship: ${repository.error}\n`);
      return EXIT_FAIL;
    }
    const req = { card, cwd, ...repository.value };
    const gitEnv =
      remote === undefined
        ? env
        : {
            ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("GIT_"))),
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_NO_REPLACE_OBJECTS: "1",
          };
    const git = deps.git({ clock: deps.clock, logger, env: gitEnv });
    const deadlineMs = await shipDeadlineMs(git, cwd, timeout);
    const shipDeps = {
      store: store.value,
      clock: deps.clock,
      logger,
      git,
      host: (at: { readonly cwd: string; readonly timeoutMs: () => number }) =>
        deps.codeHost({ clock: deps.clock, logger, env, ...at }),
      tracker: open.value,
      lockDir: join(home, "locks"),
      notice: (line: string) => deps.err(line),
      deadlineMs,
      startDeadline: (ms: number) => clockDeadline(deps.clock, ms),
      baseRed: baseRedOf(env, config.value),
      ...incidentsFor(deps, store.value),
      ledger: ledgerOf(deps, store.value, repository.value.project),
      reviews: reviewLedgerOf(deps, store.value),
      ...remote,
      events: eventsOf(deps, store.value),
      ...hqStagesFor(deps),
      ...parentUnackedOf(deps),
      ...judgeOf(deps, logger, settings.value),
    };
    const step = () => shipCard(req, shipDeps);
    const outcome = follow === true ? await followShip(step, deps.clock) : await step();
    const waivers = await waiverLines(card, reviewLedgerOf(deps, store.value), noticeOf(deps));
    deps.out(`${waivers}${outcomeLine(outcome)}\n`);
    if (outcome.kind !== "refused") return EXIT_OK;
    reportFailure(deps, outcomeLine(outcome));
    return EXIT_FAIL;
  } finally {
    store.value.close();
  }
}
