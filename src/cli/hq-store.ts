import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  projectTeams,
} from "../core/config.ts";
import { cardRefSafe } from "../core/ids.ts";
import { issueListed } from "../core/issue-allowlist.ts";
import { anyLeadPolicy, knownReviewLane, policyGoverns } from "../core/lead-policy.ts";
import type { Lock } from "../core/locks.ts";
import { err, ok, type Result } from "../core/result.ts";
import {
  evidenceApproval,
  evidenceMembershipRefusal,
  requiresCardEvidenceMembership,
  requiresEvidenceMembership,
} from "../core/spec-evidence.ts";
import type { SessionRow } from "../core/store.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { type Caller, callerOf, workerKeyCall } from "../messages/address.ts";
import { cardLock, HQ, sessionsLock } from "../sessions/spawn.ts";
import { openConnection, openKeyFileConnection, readCard } from "../trackers/cards.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import {
  HQ_OPS,
  type HqOp,
  type HqOps,
  hqOpOf,
  keyOpRefusal,
  RESUME_POLICY_PROBE,
  ReviewSettingsInput,
  type WorkerResumePolicy,
} from "./hq-ops.ts";
import { specProject } from "./review-spec-project.ts";
import { projectCallerId } from "./session-project.ts";
import { openSessionDeps } from "./sessions.ts";

const USAGE = `usage: devd hq-store <op> <json>

Runs one op on HQ's store as the caller of the session and prints one JSON line:
{"ok":true,"value":...} or {"ok":false,"reason":"..."}. Internal: a worker calls it over ssh.
`;

/** One envelope line; a value that cannot be encoded becomes a refusal. */
function envelope(
  reply:
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly reason: string },
): string {
  try {
    const line = JSON.stringify(reply);
    if (line !== undefined) return `${line}\n`;
  } catch {
    // Fall through to the refusal below.
  }
  return `${JSON.stringify({ ok: false, reason: "the op result cannot be encoded as JSON" })}\n`;
}

/** The input of an op: the text as JSON, then checked with the op's schema. */
function inputOf(op: HqOp, name: string, text: string): Result<unknown, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err(`the input is not JSON\n${USAGE}`);
  }
  try {
    const input = op.input.safeParse(raw);
    return input.success
      ? ok(input.data)
      : err(`bad input for ${name}: ${z.prettifyError(input.error)}`);
  } catch (e) {
    return err(`bad input for ${name}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Opens HQ's store from the config of this home, and returns that config with it. */
function openHqStore(deps: CliDeps): Result<{ store: Store; config: Config }, string> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return err(describeConfigError(config.error));
  const store = Store.openIn(home, config.value, deps.clock);
  return store.ok
    ? ok({ store: store.value, config: config.value })
    : err(describeStoreError(store.error));
}

const DoneOutcome = z.object({ form: z.literal("done"), session_id: z.string().min(1) });

/**
 * A done outcome recorded for a session, new or repeated, ends that session on HQ, so its
 * unit must end on its machine. The caller may be that very unit (its own `devd done`), so
 * the stop is left to a detached `devd done-cleanup`, which waits for the caller to finish
 * first. A repeat hands off again, so a redelivery after a failed stop tries again; the
 * cleanup makes at most one stop. A failure here is not the op's: the tick and the gone
 * check stop the unit later.
 */
async function handOffCleanup(input: unknown, deps: CliDeps): Promise<void> {
  const outcome = DoneOutcome.safeParse(input);
  if (!outcome.success) return;
  try {
    const opened = openSessionDeps(deps, "hq-store");
    if (!opened.ok) return;
    try {
      await opened.value.runner.detach(["done-cleanup", outcome.data.session_id]);
    } finally {
      opened.value.store.close();
    }
  } catch {
    // The delivery is retried by the tick and the gone check.
  }
}

/**
 * The ops of the done and stuck call: it reads the card, its landing and its verdict, looks up
 * the attempt and records the outcome. A repeat of that call may come from the session that the first one ended.
 */
export const OUTCOME_OPS: readonly string[] = [
  "getCard",
  "landingCommit",
  "getPmvVerdict",
  "landingState",
  "sessionAttempt",
  "recordOutcome",
];

/**
 * The ops of a verify that outlives its session: its `verify.attempt` event and its row. HQ takes
 * them from a gone session of any exit reason; `appendEvent` only for that one kind.
 */
const LATE_VERIFY_OPS: readonly string[] = ["appendEvent", "recordVerification"];

const LateEvent = z.union([
  z.looseObject({ kind: z.literal("verify.attempt") }),
  // The result that a stopped session's wait on `{command, verify}` reads.
  z.looseObject({
    kind: z.enum(["command.ok", "command.failed"]),
    data: z.looseObject({ command: z.literal("verify") }),
  }),
]);

/** True for the two calls of a late verify; an `appendEvent` counts only for its attempt and its result. */
export function lateVerifyCall(name: string, input: unknown): boolean {
  if (!LATE_VERIFY_OPS.includes(name)) return false;
  if (name !== "appendEvent") return true;
  return LateEvent.safeParse(input).success;
}

/** `devd hq-store <op> <json>`: the only code that runs an op on HQ. */
export async function hqStoreCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    {},
    z.strictObject({}),
    z.tuple([z.string().min(1), z.string()]),
  );
  if (!parsed.ok) {
    deps.err(`devd hq-store: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [name, text] = parsed.value.positionals;
  const ops: HqOps = deps.hqOps ?? HQ_OPS;
  const op = hqOpOf(ops, name);
  if (op === undefined) {
    deps.err(`devd hq-store: unknown op "${name}"; known ops: ${Object.keys(ops).join(", ")}\n`);
    return EXIT_USAGE;
  }
  const input = inputOf(op, name, text);
  if (!input.ok) {
    deps.err(`devd hq-store: ${input.error}\n`);
    return EXIT_USAGE;
  }
  return runHqOp(name, op, input.value, deps);
}

/**
 * How long an op waits for its lock. The wait leaves 10 s of the caller's limit for one call,
 * `HQ_STORE_MS`, for the ssh and the write.
 *
 * `recordSessionExit` takes the sessions lock: it can end a TL, which automatic admission
 * checks under that lock. `recordOutcome` takes only the lock of its card. Its one store
 * transaction can only end an Engineer of that card, which never makes a check under the
 * sessions lock wrong; only a resume on that card reads its writes across a restart, and the
 * resume holds the card lock. The tick pass and the session refresh hold the sessions lock over
 * ssh and tracker calls for up to minutes, so a wait for it refused `devd done` from workers.
 */
export const OUTCOME_LOCK_WAIT_MS = 20_000;

const OutcomeCard = z.object({ card: z.string() });

/**
 * The wait for the lock the op holds over its write, or null for an op with no lock. An op with
 * no lock is not awaited, so it reaches its write in the same turn, as before the card lock.
 */
function opLock(name: string, input: unknown, deps: CliDeps): Promise<Result<Lock, string>> | null {
  const lockDeps = { lockDir: join(devdHome(deps.env), "locks"), clock: deps.clock };
  if (name === "recordSessionExit") return sessionsLock(lockDeps, OUTCOME_LOCK_WAIT_MS);
  if (name !== "recordOutcome") return null;
  const outcome = OutcomeCard.safeParse(input);
  return outcome.success ? cardLock(lockDeps, outcome.data.card, OUTCOME_LOCK_WAIT_MS) : null;
}

/** The caller of the call when it may run this op with this input; else why not. */
function authorized(
  name: string,
  input: unknown,
  env: Readonly<Record<string, string | undefined>>,
  store: Store,
): Result<Caller, string> {
  const caller = callerOf(env, store, {
    retry: OUTCOME_OPS.includes(name),
    late: lateVerifyCall(name, input),
  });
  if (!caller.ok || caller.value.kind !== "key") return caller;
  const refused = keyOpRefusal(name, input, caller.value.card);
  return refused === null ? caller : err(refused);
}

/** True when the call names neither a session nor an HQ key. */
export function bareCall(env: Readonly<Record<string, string | undefined>>): boolean {
  return projectCallerId(env) === undefined && (env.DEVD_HQ_KEY ?? "") === "";
}

const ResumePolicyTarget = z.strictObject({
  session: z.uuid(),
  card: z.string().min(1),
  project: z.string().min(1).nullable(),
});

function parsedPolicyTarget(request: string): z.infer<typeof ResumePolicyTarget> | null {
  try {
    const target = ResumePolicyTarget.safeParse(JSON.parse(request));
    return target.success ? target.data : null;
  } catch {
    return null;
  }
}

function resumePolicyCallerAllowed(
  target: z.infer<typeof ResumePolicyTarget>,
  env: CliDeps["env"],
  store: Store,
): boolean {
  if (bareCall(env)) return true;
  const caller = authorized("ping", {}, env, store);
  if (!caller.ok || caller.value.kind !== "session") return false;
  const actor = store.getSession(caller.value.from);
  return actor !== null && isWorkerResumeTarget(actor, target);
}

/** HQ itself answers, and only for a card its project lists. */
const centralPolicyConfig = (config: Config, target: z.infer<typeof ResumePolicyTarget>): boolean =>
  config.hq === undefined && issueListed(config, target.project, target.card);

/** A missing central row still needs its own locally established legacy approval. */
async function workerResumePolicy(
  request: string,
  deps: CliDeps,
): Promise<z.infer<typeof WorkerResumePolicy>> {
  const target = parsedPolicyTarget(request);
  if (target === null || !workerKeyCall(deps.env)) return "refused";
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok || !centralPolicyConfig(config.value, target)) return "refused";
  const opened = Store.openReadOnly(config.value.db_path ?? join(home, "devd.db"), deps.clock);
  if (!opened.ok) return "refused";
  try {
    if (!resumePolicyCallerAllowed(target, deps.env, opened.value)) return "refused";
    const row = opened.value.getSession(target.session);
    if (row !== null && !isWorkerResumeTarget(row, target)) return "refused";
    if (evidenceApproval(opened.value, config.value, target.card, target.project) !== undefined)
      return "refused";
    if (!canCheckWorkerMembership(target, config.value, opened.value, row)) return "refused";
    if (!(await confirmsResumeMembership(target, config.value, home, deps))) return "refused";
    return row === null ? "local" : "confirmed";
  } catch {
    return "refused";
  } finally {
    opened.value.close();
  }
}

function canCheckWorkerMembership(
  target: z.infer<typeof ResumePolicyTarget>,
  config: Config,
  store: Store,
  row: SessionRow | null,
): boolean {
  const { project, card } = target;
  return (
    !requiresCardEvidenceMembership(config, store, project, card) ||
    (row !== null && requiresEvidenceMembership(config, project))
  );
}

function isWorkerResumeTarget(
  row: SessionRow,
  target: z.infer<typeof ResumePolicyTarget>,
): boolean {
  return (
    row.role === "engineer" &&
    row.machine !== HQ &&
    row.card_id === target.card &&
    row.project === target.project
  );
}

async function confirmsResumeMembership(
  target: z.infer<typeof ResumePolicyTarget>,
  config: Config,
  home: string,
  deps: CliDeps,
): Promise<boolean> {
  const { card, project } = target;
  const id = cardRefSafe(card);
  if (!id.success) return false;
  if (project === null || !requiresEvidenceMembership(config, project)) {
    const team = id.data.split("-")[0];
    const connection = project === null ? undefined : config.projects?.[project]?.connection;
    // A local-only project cannot stand in for a namespace with active evidence rules.
    return !Object.entries(config.projects ?? {}).some(
      ([name, configured]) =>
        requiresEvidenceMembership(config, name) &&
        configured.connection !== undefined &&
        projectTeams(config, name).some((t) => t.toUpperCase() === team) &&
        configured.connection !== connection,
    );
  }
  const fromEnv = openConnection(config, project, deps.env, deps.tracker);
  const open =
    !fromEnv.ok && fromEnv.error.kind === "missing-api-key"
      ? openKeyFileConnection(config, project, home, deps.tracker)
      : fromEnv;
  if (!open.ok) return false;
  const read = await readCard(open.value, id.data);
  return (
    read.ok &&
    evidenceMembershipRefusal(config, id.data, project, open.value.name, {
      id: read.value.projectId,
      name: read.value.project,
    }) === null
  );
}

async function barePing(deps: CliDeps): Promise<number> {
  deps.out(envelope({ ok: true, value: { session_id: null } }));
  return EXIT_OK;
}

async function resumePolicyPing(target: string, deps: CliDeps): Promise<number> {
  const policy = await workerResumePolicy(target, deps);
  deps.out(envelope({ ok: true, value: { session_id: null, worker_resume_policy: policy } }));
  return EXIT_OK;
}

/** HQ confirms an unknown legacy lane without writing a worker's requested binding. */
async function legacyReviewLane(
  input: unknown,
  caller: Caller,
  config: Config,
  store: Store,
  deps: CliDeps,
): Promise<string | undefined> {
  const {
    kind,
    evidence_card: card,
    evidence_project: requested,
  } = ReviewSettingsInput.parse(input);
  if (
    kind !== "spec" ||
    card === undefined ||
    !anyLeadPolicy(config, store, card) ||
    knownReviewLane(config, store, card) !== undefined
  )
    return undefined;
  const session = caller.kind === "session" ? store.getSession(caller.from) : null;
  if (
    (caller.card !== undefined && caller.card !== card) ||
    (session?.card_id != null && session.card_id !== card)
  )
    return undefined;
  const selected = requested ?? session?.project ?? undefined;
  try {
    const resolved = await specProject(config, card, deps, selected, selected !== undefined, true);
    if (
      resolved.error !== undefined ||
      resolved.project === undefined ||
      policyGoverns(config, store, resolved.project, card)
    )
      return undefined;
    return resolved.project;
  } catch {
    // Ambiguous or unavailable ownership keeps the existing central-review refusal.
    return undefined;
  }
}

/** Authenticate and execute one already validated operation. */
async function runHqOp(name: string, op: HqOp, input: unknown, deps: CliDeps): Promise<number> {
  const target = deps.env[RESUME_POLICY_PROBE];
  if (name === "ping" && target !== undefined) return resumePolicyPing(target, deps);
  if (name === "ping" && bareCall(deps.env)) return barePing(deps);
  const opened = openHqStore(deps);
  if (!opened.ok) {
    deps.err(`devd hq-store: ${opened.error}\n`);
    return EXIT_USAGE;
  }
  const { store, config } = opened.value;
  let held: Lock | undefined;
  try {
    const locking = opLock(name, input, deps);
    const acquired = locking === null ? ok(undefined) : await locking;
    if (!acquired.ok) {
      deps.out(envelope({ ok: false, reason: acquired.error }));
      return EXIT_OK;
    }
    held = acquired.value;
    const caller = authorized(name, input, deps.env, store);
    if (!caller.ok) {
      deps.out(envelope({ ok: false, reason: caller.error }));
      return EXIT_OK;
    }
    const sessionId = deps.env.DEVD_SESSION_ID || null;
    try {
      const confirmedLane =
        name === "reviewSettings"
          ? await legacyReviewLane(input, caller.value, config, store, deps)
          : undefined;
      const value = op.run(store, input, { ...caller.value, sessionId }, config, {
        legacyReviewLane: confirmedLane,
      });
      deps.out(envelope({ ok: true, value }));
      held?.release();
      if (name === "recordOutcome") await handOffCleanup(input, deps);
    } catch (e) {
      deps.out(envelope({ ok: false, reason: e instanceof Error ? e.message : String(e) }));
    }
    return EXIT_OK;
  } finally {
    held?.release();
    store.close();
  }
}
