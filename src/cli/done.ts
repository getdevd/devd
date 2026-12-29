import { join } from "node:path";
import { z } from "zod";
import {
  describeConfigError,
  devdHome,
  HQ_MACHINE,
  isInstalledEnvironment,
  loadConfig,
} from "../core/config.ts";
import { CardRef, cardRef, trackerIdOf } from "../core/ids.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { assertNever, err, ok, type Result } from "../core/result.ts";
import { describeStoreError, type EventRow, type SessionRow, Store } from "../core/store.ts";
import { callerOf, checkAddress } from "../messages/address.ts";
import { environmentShows } from "../pmv/landed-env.ts";
import { fetchGet } from "../pmv/web-version.ts";
import { stopCodexAttemptCall } from "../remote/worker.ts";
import {
  type DoneDeps,
  type DoneOutcome,
  describeDoneError,
  doneCard,
  provesSession,
  readDoneLanding,
  runHandoff,
} from "../sessions/done.ts";
import { supervisedCard } from "../sessions/local-supervisor.ts";
import { usesCodexSession } from "../sessions/ref.ts";
import { CODEX_ENGINEER_VARIABLE } from "../sessions/runner.ts";
import { hashSessionSecret, SESSION_SECRET_VARIABLE } from "../sessions/secret.ts";
import { cardLock } from "../sessions/spawn.ts";
import { engineerSession } from "../sessions/worktrees.ts";
import { parseCommand, parseFlags } from "./args.ts";
import { refreshSessionCard } from "./card.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE, noticeOf } from "./deps.ts";
import { describeHqError, hqCallOf, hqStore } from "./hq-call.ts";
import { HQ_OPS } from "./hq-ops.ts";
import { deliver } from "./messages.ts";
import { openSessionDeps } from "./sessions.ts";
import { cliTransport } from "./spawn.ts";
import { hqCommitDeployed, hqDescends, hqInTag, readInstalledVersion } from "./tick.ts";

const USAGE = `usage: devd done --card <id> [--already-satisfied] [--blocked <reason>]

  --card <id>          the card whose Engineer is finished
  --already-satisfied  the requested behavior is on the default branch tip already: finish
                       with no landing. Needs a clean worktree checked out at that tip and a
                       PASS proof of every numbered criterion against that commit, recorded
                       with devd proof record (a [post-deploy] proof in its environment).
                       Writes one card.done that names the commit; the card has no merge
                       time. A changed branch is refused: it goes through verify, review and ship.
  --blocked <reason>   deprecated, use devd stuck "<reason>": the Engineer cannot go on;
                       record why, end the session and keep the worktree and branch

Without --blocked, the card must have landed (devd ship printed merged). devd then
records card.done, ends the Engineer (exit reason done) and removes the card's worktree
and local branch. Exits 1, with nothing changed, when the card has not landed, or when the
newest landing has a failed criterion that a worker can fix: make the next landing, or run
devd stuck. A landed card whose only open criteria are post-deploy criteria of the verifier gets
card.done and stays verifying. A landed card with no devd pmv verdict otherwise, or whose
failures only the HQ host can fix, gets card.held instead: the session ends and the card stays open. Exits 0 then. Run by the
Engineer itself, devd records the event and hands the stop and the removal to a devd
call it starts outside the session, since the stop ends the session's processes.
`;

const HANDOFF_USAGE = `usage: devd done-handoff <id>

Internal: the call an Engineer's own devd done starts outside its session. It stops the
session and, for a landed card, removes the worktree and branch. Refused, with nothing
changed, for an unknown, used or stale handoff, or inside the session itself.
`;

/** How long `devd done` waits for the detached call's result, and how often it looks. */
const HANDOFF_WAIT_MS = 20_000;
const HANDOFF_POLL_MS = 1000;

const AttemptReply = z.object({ attempt: z.number().int().nonnegative() });

const DoneFlags = z.strictObject({
  card: CardRef,
  blocked: z.string().trim().min(1).optional(),
  "already-satisfied": z.boolean().optional(),
});

function outcomeText(card: string, outcome: DoneOutcome): string {
  switch (outcome.kind) {
    case "done": {
      const steps = [
        outcome.stopped === null ? "no live session" : `stopped ${outcome.stopped}`,
        outcome.removed === null ? "no worktree recorded" : `removed ${outcome.removed}`,
      ];
      return `done ${card}: ${steps.join(", ")}`;
    }
    case "already-done":
      return `card ${card} is already done`;
    case "handed-off": {
      const kept = outcome.worktree === null ? "" : `, kept ${outcome.worktree}`;
      return outcome.form === "done"
        ? `done ${card}: stopping ${outcome.session}, then removing ${outcome.worktree ?? "no worktree recorded"}, outside the session`
        : `blocked ${card}: stopping ${outcome.session} outside the session${kept}`;
    }
    case "blocked": {
      const steps = [
        outcome.stopped === null ? "no live session" : `stopped ${outcome.stopped}`,
        outcome.kept === null ? "no worktree recorded" : `kept ${outcome.kept}`,
      ];
      return `blocked ${card}: ${steps.join(", ")}`;
    }
    default:
      return assertNever(outcome);
  }
}

const REASON_LIMIT = 1000;

const STUCK_USAGE = `usage: devd stuck "<reason>" --cause "<text>" --tried "<text>" [--card <id>]

  --cause <text>  what failed and why; find the cause first
  --tried <text>  what you tried to fix it
  --card <id>     the card to block; defaults to the card of the calling session
  The reason, cause and tried texts are joined as "<reason> / Cause: <cause> / Tried: <tried>".
  The joined text is limited to 1000 Unicode characters after trimming.

The Engineer cannot go on: devd records why, ends the session (exit reason blocked), keeps
the worktree and branch, and asks the project's TL the same question as devd ask would.
The answer comes back as a message. Exits 2, with nothing changed, for an empty reason, a
missing or blank --cause or --tried, a call outside a session without --card, or a caller that is not the card's Engineer.
`;

const StuckFlags = z.strictObject({
  card: CardRef.optional(),
  cause: z.string().optional(),
  tried: z.string().optional(),
});
const ReasonArg = z.tuple([z.string().trim().min(1)]);

/** Replaceable steps of the block, for tests. */
export type BlockHooks = {
  readonly addMessage?: (store: Store, m: Parameters<Store["addMessage"]>[0]) => number;
  readonly deliverTo?: typeof deliver;
};

/** The card to block and the project to ask, or why the caller may not block. */
export function callerCard(
  store: Store,
  env: CliDeps["env"],
  card: string | undefined,
):
  | { ok: true; card: string; from: string | null; project: string | null }
  | { ok: false; error: string } {
  const id = env.DEVD_SESSION_ID;
  if (id === undefined || id === "") {
    if (card === undefined) return { ok: false, error: "--card is required outside a session" };
    return { ok: true, card, from: null, project: null };
  }
  const row = store.getSession(id);
  if (row === null) return { ok: false, error: `DEVD_SESSION_ID ${id} is not a known session` };
  if (row.card_id === null) return { ok: false, error: "this session has no card to block" };
  if (card !== undefined && card !== row.card_id && card !== trackerIdOf(row.card_id))
    return { ok: false, error: `this session blocks only its own card ${row.card_id}` };
  if (row.role !== "engineer") return { ok: false, error: "only an Engineer can block a card" };
  if (engineerSession(store, row.card_id)?.session_id !== row.session_id)
    return { ok: false, error: `this is not the latest Engineer of card ${row.card_id}` };
  return {
    ok: true,
    card: cardRef(row.card_id),
    from: row.session_id,
    project: row.project,
  };
}

/** Routes a supervised worker's blocker to its local operator. */
function blockAskTarget(
  store: Store,
  row: ReturnType<Store["getSession"]>,
  project: string | null,
): string | null {
  if (supervisedCard(store, row) !== null) return "owner";
  return project === null ? null : `tl:${project}`;
}

/** What the ask step needs from the caller; `from` and `target` are null outside a session. */
type AskPlan = {
  readonly command: "stuck" | "done";
  readonly from: string | null;
  readonly target: string | null;
  readonly reason: string;
};

const HQ_ASK_MS = 120_000;

/** The id that HQ printed for the ask it queued, or null. */
function queuedId(stdout: string): number | null {
  const id = /queued (\d+)/.exec(stdout)?.[1];
  return id === undefined ? null : Number(id);
}

/** The request of a block: the ask it was given, when one was stored. */
function blockRequest(
  card: string,
  reason: string,
  env: CliDeps["env"],
  stored: { readonly id: number | null } | null,
) {
  return { card, blocked: reason, env, ...(stored?.id == null ? {} : { ask: stored.id }) };
}

/**
 * Stores the ask to the project's TL, or on a worker has HQ do it. Returns the address to
 * deliver to, or null when nothing was stored. A failure is a warning, never an error.
 */
async function storeAsk(
  plan: AskPlan,
  store: Store,
  deps: CliDeps,
  call: ReturnType<typeof hqCallOf>,
  hooks: BlockHooks,
): Promise<{ readonly to: string | null; readonly id: number | null } | null> {
  const { target, from, reason } = plan;
  if (target === null || from === null) return null;
  const warn = (w: string) => noticeOf(deps)(`devd ${plan.command}: warning: ${w}\n`);
  try {
    if (call !== null) {
      // A worker keeps no messages: HQ's own ask stores and delivers it.
      const sent = await call(["ask", target, reason], { timeoutMs: HQ_ASK_MS });
      if (!sent.ok) warn(`ask not sent: ${describeHqError(sent.error)}`);
      else if (sent.value.exitCode !== 0)
        warn(`ask not sent: ${(sent.value.stdout + sent.value.stderr).trim()}`);
      else {
        return { to: null, id: queuedId(sent.value.stdout) };
      }
      return null;
    }
    const checked = checkAddress(target, store, Object.keys(loadProjects(deps)));
    if (!checked.ok) {
      warn(`ask not sent: ${checked.error}`);
      return null;
    }
    const add = hooks.addMessage ?? ((st, m) => st.addMessage(m));
    const id = add(store, {
      kind: "session-ask",
      type: "ask",
      from,
      to: checked.value,
      text: reason,
    });
    store.noteEngineerAsk(id);
    return { to: checked.value, id };
  } catch (e) {
    warn(`ask not stored: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * Waits for the detached call's own result event. A stop that worked ends this process
 * first, so reaching a result here means the stop did not: only an event with this
 * handoff's id counts, never one of another handoff.
 */
async function awaitHandoff(
  command: "stuck" | "done",
  card: string,
  handedOff: Extract<DoneOutcome, { kind: "handed-off" }>,
  store: Store,
  deps: CliDeps,
): Promise<boolean> {
  const end = deps.clock.now() + HANDOFF_WAIT_MS;
  for (;;) {
    const events = store.eventsOfKind("done.handoff-failed", "done.handoff-completed");
    const mine = events.filter((e) => e.data.handoff_id === handedOff.handoffId);
    const failed = mine.find((e) => e.kind === "done.handoff-failed");
    if (failed !== undefined) {
      const sessionId = store.getHandoff(handedOff.handoffId)?.session_id ?? handedOff.session;
      deps.err(
        `devd ${command}: the handoff did not finish: ${String(failed.data.reason)}; the ${handedOff.form} form for card ${card} was requested; check session ${sessionId} with devd sessions, and run devd stop ${sessionId} if it still runs\n`,
      );
      return false;
    }
    if (mine.length > 0) {
      deps.out(`${outcomeText(card, handedOff)}\n`);
      return true;
    }
    if (deps.clock.now() >= end) break;
    await deps.clock.sleep(HANDOFF_POLL_MS);
  }
  deps.err(
    `devd ${command}: the stop is not confirmed after 20 s; session ${handedOff.session} may still run; check devd sessions\n`,
  );
  return false;
}

/**
 * Reads whether the installed devd or the web origin of a repo runs a commit. The installed
 * devd is the one on PATH, not the running process, so a source build cannot vouch for it.
 */
export function environmentShown(
  deps: CliDeps,
  git: Parameters<typeof hqInTag>[0],
): NonNullable<DoneDeps["environmentShows"]> {
  const inTag = hqInTag(git);
  const deployed = hqCommitDeployed(git);
  const descends = hqDescends(git);
  return async (env, commit, cwd) => {
    const version = isInstalledEnvironment(env) ? await readInstalledVersion(deps) : "";
    if (version === null) return "unknown";
    return environmentShows(
      env,
      { repo: cwd, commit, version },
      { inTag, deployed, descends, get: fetchGet },
    );
  };
}

/**
 * Runs `doneCard` and prints its outcome, warnings and error under `command`'s name. A
 * handed-off outcome waits for the detached call's result.
 */
async function runDone(
  command: "stuck" | "done",
  card: string,
  req: Parameters<typeof doneCard>[0],
  doneDeps: Parameters<typeof doneCard>[1],
  deps: CliDeps,
): Promise<boolean> {
  const res = await doneCard(req, {
    env: deps.env,
    environmentShows: environmentShown(deps, doneDeps.git),
    ...doneDeps,
  });
  if (!res.ok) {
    deps.err(`devd ${command}: ${describeDoneError(res.error)}\n`);
    return false;
  }
  if (res.value.kind === "handed-off") {
    return awaitHandoff(command, card, res.value, doneDeps.store, deps);
  }
  if (res.value.kind !== "already-done")
    for (const w of res.value.warnings) noticeOf(deps)(`devd ${command}: warning: ${w}\n`);
  deps.out(`${outcomeText(card, res.value)}\n`);
  return true;
}

function warnMissingProject(
  command: string,
  from: string | null,
  project: string | null,
  deps: CliDeps,
): void {
  if (from !== null && project === null)
    noticeOf(deps)(`devd ${command}: warning: project unavailable; ask cannot be routed\n`);
}

/**
 * The block both `devd stuck` and `devd done --blocked` run: the existing blocked path of
 * `doneCard`, plus an `ask` to the TL of the caller's project, stored before the stop.
 */
async function blockCard(
  command: "stuck" | "done",
  cardArg: string | undefined,
  reason: string,
  deps: CliDeps,
  hooks: BlockHooks,
): Promise<number> {
  if (Array.from(reason).length > REASON_LIMIT) {
    deps.err(`devd ${command}: reason exceeds 1000 Unicode characters; shorten it and retry\n`);
    return EXIT_USAGE;
  }
  if (remoteCodexCaller(deps)) return reportCodexBlock(command, cardArg, reason, deps);
  const opened = openSessionDeps(deps, command);
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const { store } = opened.value;
  try {
    const who = callerCard(store, deps.env, cardArg);
    if (!who.ok) {
      deps.err(`devd ${command}: ${who.error}\n`);
      return EXIT_USAGE;
    }
    const row = who.from === null ? null : store.getSession(who.from);
    const authenticated =
      row !== null && callerOf(deps.env, store, { retry: row.exit_reason === "blocked" }).ok;
    const context = `Card: ${authenticated ? (row.card_id ?? "unavailable") : "unavailable"}; project: ${authenticated ? (row.project ?? "unavailable") : "unavailable"}`;
    warnMissingProject(command, who.from, who.project, deps);
    const call = hqCallOf(deps);
    const plan: AskPlan = {
      command,
      from: who.from,
      target: blockAskTarget(store, authenticated ? row : null, who.project),
      reason: `${reason}\n${context}`,
    };
    const doneDeps = { ...opened.value, ...(call === null ? {} : hqBlockDeps(call, deps)) };
    // The ask is stored and the TL woken before doneCard takes the sessions lock: a held
    // lock then cannot lose the ask, and the detached stop cannot start before the wake.
    // The ask stays even when doneCard then refuses the block.
    const stored = await storeAsk(plan, store, deps, call, hooks);
    if (stored?.to != null) await deliverAsk(command, stored.to, deps, hooks);
    const req = blockRequest(who.card, reason, deps.env, stored);
    const done = await runDone(command, who.card, req, doneDeps, deps);
    return done ? EXIT_OK : EXIT_FAIL;
  } finally {
    store.close();
  }
}

function remoteCodexCaller(deps: CliDeps): boolean {
  return deps.env[CODEX_ENGINEER_VARIABLE] === "1" && hqCallOf(deps) !== null;
}

async function reportCodexBlock(
  command: "stuck" | "done",
  card: string | undefined,
  reason: string,
  deps: CliDeps,
): Promise<number> {
  return callCodexOutcome("codex-block", command, card, deps, reason);
}

async function callCodexOutcome(
  verb: "codex-block" | "codex-done",
  command: "stuck" | "done",
  card: string | undefined,
  deps: CliDeps,
  stdin?: string,
): Promise<number> {
  const call = hqCallOf(deps);
  if (call === null) return EXIT_FAIL;
  const sent = await call(["hq", verb, ...(card === undefined ? [] : [card])], {
    timeoutMs: 150_000,
    ...(stdin === undefined ? {} : { stdin }),
  });
  if (!sent.ok) {
    deps.err(`devd ${command}: ${describeHqError(sent.error)}\n`);
    return EXIT_FAIL;
  }
  deps.out(sent.value.stdout);
  deps.err(sent.value.stderr);
  return sent.value.exitCode ?? EXIT_FAIL;
}

function failCodexBlock(deps: CliDeps, reason: string): number {
  deps.err(`devd stuck: ${reason}\n`);
  return EXIT_FAIL;
}

/** The coordinator retains the blocker and contacts only the authenticated attempt's worker. */
export async function codexBlockCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const cardArg = z.tuple([CardRef.optional()]).safeParse([args[0]]);
  const reason = (await deps.readStdin()).trim();
  if (
    !cardArg.success ||
    args.length > 1 ||
    reason === "" ||
    Array.from(reason).length > REASON_LIMIT
  )
    return failCodexBlock(deps, "invalid card or blocker text");
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return failCodexBlock(deps, describeConfigError(config.error));
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) return failCodexBlock(deps, describeStoreError(opened.error));
  const store = opened.value;
  try {
    return await finishCodexBlock(store, cardArg.data[0], reason, home, deps);
  } catch (cause) {
    return failCodexBlock(deps, String(cause));
  } finally {
    store.close();
  }
}

async function finishCodexBlock(
  store: Store,
  cardArg: string | undefined,
  reason: string,
  home: string,
  deps: CliDeps,
): Promise<number> {
  const caller = callerOf(deps.env, store, { retry: true });
  if (!caller.ok || caller.value.kind !== "session")
    return failCodexBlock(deps, "an authenticated Engineer session is required");
  const row = store.getSession(caller.value.from);
  const card = row?.card_id;
  if (card === undefined || card === null || (cardArg !== undefined && cardArg !== card))
    return failCodexBlock(deps, "the caller can only block its own card");
  const lock = await cardLock({ lockDir: join(home, "locks"), clock: deps.clock }, card, 20_000);
  if (!lock.ok) return failCodexBlock(deps, lock.error);
  let target: string | null = null;
  try {
    const current = callerOf(deps.env, store, { retry: true });
    if (!current.ok || current.value.from !== caller.value.from)
      return failCodexBlock(deps, "the attempt changed before the block was recorded");
    const result = await blockRemoteCodex(store, caller.value.from, card, reason, home, deps);
    if (!result.ok) return failCodexBlock(deps, result.error);
    target = result.value;
  } finally {
    lock.value.release();
  }
  if (target !== null && target !== "owner") await deliverAsk("stuck", target, deps, {});
  deps.out(`blocked ${card}: worker stopped, kept the assigned worktree\n`);
  return EXIT_OK;
}

async function blockRemoteCodex(
  store: Store,
  session: string,
  card: string,
  reason: string,
  home: string,
  deps: CliDeps,
) {
  const row = store.newestEngineerSession(card, true);
  const secret = deps.env[SESSION_SECRET_VARIABLE];
  if (
    row?.session_id !== session ||
    !usesCodexSession(row) ||
    row.machine === HQ_MACHINE ||
    row.verifier === true ||
    row.tester === true ||
    secret === undefined
  )
    return err("only the current Codex Engineer can block this card");
  const attempt = store.sessionAttempt(session);
  const id = outcomeId(card, session, attempt, "blocked");
  const target = blockAskTarget(store, row, row.project) ?? "owner";
  const checked = checkAddress(target, store, Object.keys(loadProjects(deps)));
  if (!checked.ok) return err(checked.error);
  const prior = store.eventWhere("codex.block-ask", { key: id }, "newest");
  if (row.status === "gone" && prior === null) return err("the attempt has already ended");
  if (prior !== null && prior.data.reason !== reason)
    return err("this attempt already reported a different blocker");
  if (prior === null)
    store.atomicallyNow(() => {
      const text = `${reason}\nCard: ${card}; project: ${row.project ?? "unavailable"}`;
      const asked = store.addMessage({
        kind: "session-ask",
        type: "ask",
        from: session,
        to: checked.value,
        text,
      });
      store.noteEngineerAsk(asked);
      store.appendEvent("codex.block-ask", { key: id, card, session, reason, ask: asked });
    });
  const stopped = await stopReportedCodex(
    row,
    prior !== null,
    hashSessionSecret(secret),
    home,
    deps,
  );
  if (!stopped.ok) return stopped;
  store.recordOutcome({
    outcome_id: id,
    card,
    session_id: session,
    attempt,
    form: "blocked",
    reason: "blocked",
    data: {
      card,
      session,
      reason,
      ask: String(store.eventWhere("codex.block-ask", { key: id }, "newest")?.data.ask ?? ""),
    },
  });
  return ok(checked.value);
}

async function stopReportedCodex(
  row: SessionRow,
  retry: boolean,
  attemptHash: string,
  home: string,
  deps: CliDeps,
): Promise<Result<void, string>> {
  if (row.status === "gone")
    return retry && row.exit_reason === "blocked"
      ? ok(undefined)
      : err("the attempt has already ended");
  return stopRunningCodex(row, attemptHash, home, deps);
}

async function stopRunningCodex(
  row: SessionRow,
  attemptHash: string,
  home: string,
  deps: CliDeps,
): Promise<Result<void, string>> {
  const logger = new JsonlFileLogger(join(home, "devd.log"), deps.clock);
  const stopped = await stopCodexAttemptCall(cliTransport({ logger, home, deps }), row.machine, {
    session_id: row.session_id,
    attempt_hash: attemptHash,
  });
  if (!stopped.ok) return err(stopped.error.detail);
  if (stopped.value.result === "failed") return err(stopped.value.reason);
  if (stopped.value.result === "still-running") return err("the assigned unit is still running");
  return ok(undefined);
}

/** Admit completion on the coordinator without opening the worker store in Codex. */
export async function codexDoneCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const fail = (reason: string) => {
    deps.err(`devd done: ${reason}\n`);
    return EXIT_FAIL;
  };
  const parsed = z.tuple([CardRef]).safeParse(args);
  if (!parsed.success) return fail("expected one assigned card");
  const [card] = parsed.data;
  const home = devdHome(deps.env);
  const opened = openSessionDeps(deps, "done");
  if (!opened.ok) return fail(opened.error);
  const { store } = opened.value;
  try {
    const lock = await cardLock({ lockDir: join(home, "locks"), clock: deps.clock }, card, 20_000);
    if (!lock.ok) return fail(lock.error);
    try {
      return await finishCodexDone(card, home, opened.value, deps, fail);
    } finally {
      lock.value.release();
    }
  } finally {
    store.close();
  }
}

async function finishCodexDone(
  card: string,
  home: string,
  opened: DoneDeps,
  deps: CliDeps,
  fail: (reason: string) => number,
): Promise<number> {
  const { store } = opened;
  const caller = callerOf(deps.env, store, { retry: true });
  const row = store.newestEngineerSession(card, true);
  const secret = deps.env[SESSION_SECRET_VARIABLE];
  if (
    !caller.ok ||
    caller.value.kind !== "session" ||
    row?.session_id !== caller.value.from ||
    !usesCodexSession(row) ||
    row.machine === HQ_MACHINE ||
    secret === undefined
  )
    return fail("only the current Codex Engineer can finish this card");

  const attempt = store.sessionAttempt(row.session_id);
  const key = outcomeId(card, row.session_id, attempt, "done");
  const prior = store.eventWhere("codex.finish-intent", { key }, "newest");
  const attemptHash = hashSessionSecret(secret);
  const sameAttempt = () =>
    store.sessionSecretHash(row.session_id) === attemptHash &&
    store.sessionAttempt(row.session_id) === attempt &&
    store.newestEngineerSession(card, true)?.session_id === row.session_id;
  if (row.status === "gone" && (row.exit_reason !== "done" || prior === null))
    return fail("the attempt has already ended");

  const outcome = await recordCodexDoneLanding(card, row, attempt, key, prior, opened, sameAttempt);
  if (!outcome.ok) return fail(outcome.error);
  const held = outcome.value;
  // The normal done cleanup can finish the stop if killing the unit interrupts this reply.
  if (store.eventWhere("codex.finish-stopped", { key }, "newest") === null) {
    if (!sameAttempt()) return fail("the assignment changed before the stop");
    const stopped = await stopRunningCodex(row, attemptHash, home, deps);
    if (!stopped.ok) return fail(`completion recorded; worker stop pending: ${stopped.error}`);
    store.appendEvent("codex.finish-stopped", { key, card, session: row.session_id });
  }
  deps.out(
    held === null ? `done ${card}\n` : `stopped Engineer for ${card}; post-merge check pending\n`,
  );
  if (held !== null) deps.err(`devd done: ${held}\n`);
  return EXIT_OK;
}

async function recordCodexDoneLanding(
  card: string,
  row: SessionRow,
  attempt: number,
  key: string,
  prior: EventRow | null,
  opened: DoneDeps,
  sameAttempt: () => boolean,
): Promise<Result<string | null, string>> {
  const { store } = opened;
  let held = typeof prior?.data.reason === "string" ? prior.data.reason : null;
  if (prior === null || held !== null) {
    const landing = await readDoneLanding(card, opened);
    if (!landing.ok) return err(describeDoneError(landing.error));
    held = landing.value.held;
    const recorded =
      (prior !== null && held !== null) ||
      store.atomicallyNow(() => {
        if (
          !sameAttempt() ||
          (prior === null && store.getSession(row.session_id)?.status === "gone")
        )
          return false;
        store.recordOutcome({
          outcome_id: held === null ? key : outcomeId(card, row.session_id, attempt, "held", held),
          card,
          session_id: row.session_id,
          attempt,
          form: held === null ? "done" : "held",
          reason: "done",
          data: { card, session: row.session_id, ...(held === null ? {} : { reason: held }) },
        });
        store.appendEvent("codex.finish-intent", {
          key,
          card,
          session: row.session_id,
          reason: held,
        });
        return true;
      });
    if (!recorded) return err("the assignment changed before completion");
  }

  return ok(held);
}

async function deliverAsk(
  command: "stuck" | "done",
  to: string,
  deps: CliDeps,
  hooks: BlockHooks,
): Promise<void> {
  try {
    // Delivery is best effort: whatever it prints is a notice, not the command's result.
    await (hooks.deliverTo ?? deliver)({ ...deps, err: noticeOf(deps) }, command, to);
  } catch (e) {
    noticeOf(deps)(
      `devd ${command}: warning: ask not delivered: ${e instanceof Error ? e.message : String(e)}\n`,
    );
  }
}

function loadProjects(deps: CliDeps): Record<string, unknown> {
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  return config.ok ? (config.value.projects ?? {}) : {};
}

/**
 * The id of one outcome: the hex sha256 of the JSON of card, session, attempt, form and,
 * for a held outcome, its reason. The reason is part of the id because HQ
 * refuses a repeat of an id with other content, and a held outcome's reason can change
 * between two `devd done` calls on the same gone session (the post-merge verdict can land
 * in between). A restarted call with the same reason still makes the same id.
 */
export function outcomeId(
  card: string,
  sessionId: string | null,
  attempt: number | null,
  form: "done" | "held" | "blocked",
  reason?: string,
): string {
  const parts =
    reason === undefined
      ? [card, sessionId, attempt, form]
      : [card, sessionId, attempt, form, reason];
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** The HQ-recording callbacks a worker passes to `doneCard`. */
function hqBlockDeps(call: NonNullable<ReturnType<typeof hqCallOf>>, deps: CliDeps) {
  /**
   * One idempotent `recordOutcome` call: the event, the outcome row and the session exit
   * are HQ's one transaction. The id is derived from the session's attempt, so a restarted
   * call makes the same id and a lost reply never doubles the event.
   */
  const recordOnHq = async (
    form: "done" | "held" | "blocked",
    data: Record<string, string | null>,
    card: string,
    session: string | null,
    reason?: string,
  ) => {
    const ask = (name: string, input: unknown) => hqStore(call, deps.clock, HQ_OPS, name, input);
    let attempt: number | null = null;
    if (session !== null) {
      const found = await ask("sessionAttempt", { session_id: session });
      if (!found.ok) return err(found.error.message);
      attempt = AttemptReply.parse(found.value).attempt;
    }
    const sent = await ask("recordOutcome", {
      outcome_id: outcomeId(card, session, attempt, form, reason),
      card,
      session_id: session,
      attempt,
      form,
      data,
      reason: form === "held" ? "done" : form,
    });
    return sent.ok ? ok(undefined) : err(sent.error.message);
  };
  return {
    blockOnHq: (b: { card: string; session: string | null; reason: string; ask?: number }) =>
      recordOnHq(
        "blocked",
        {
          card: b.card,
          session: b.session,
          reason: b.reason,
          ...(b.ask === undefined ? {} : { ask: String(b.ask) }),
        },
        b.card,
        b.session,
      ),
    doneOnHq: (d: { card: string; session: string | null; reason?: string; satisfied?: string }) =>
      recordOnHq(d.reason === undefined ? "done" : "held", d, d.card, d.session, d.reason),
  };
}

/** `devd stuck "<reason>" [--card <id>]`, with replaceable steps for tests. */
export const stuckCommandWith =
  (hooks: BlockHooks) =>
  async (args: readonly string[], deps: CliDeps): Promise<number> => {
    const parsed = parseCommand(
      args,
      { card: { type: "string" }, cause: { type: "string" }, tried: { type: "string" } },
      StuckFlags,
      ReasonArg,
    );
    if (!parsed.ok) {
      deps.err(`devd stuck: ${parsed.error}\n${STUCK_USAGE}`);
      return EXIT_USAGE;
    }
    const { card, cause, tried } = parsed.value.flags;
    const missing = [
      { name: "--cause", text: cause },
      { name: "--tried", text: tried },
    ].find((f) => f.text === undefined || f.text.trim() === "");
    if (missing !== undefined) {
      deps.err(
        `devd stuck: ${missing.name} is required: find the cause and try a fix first, then say what failed and why (--cause) and what you tried (--tried)\n${STUCK_USAGE}`,
      );
      return EXIT_USAGE;
    }
    const reason = `${parsed.value.positionals[0]} / Cause: ${cause?.trim()} / Tried: ${tried?.trim()}`;
    return blockCard("stuck", card, reason, deps, hooks);
  };

/** `devd stuck "<reason>" --cause "<text>" --tried "<text>" [--card <id>]`. */
export const stuckCommand = stuckCommandWith({});

/** Why `--already-satisfied` cannot run with these flags and this caller, or null. */
function satisfiedRefusal(
  flag: boolean,
  blocked: string | undefined,
  deps: CliDeps,
): string | null {
  if (!flag) return null;
  if (blocked !== undefined) return "--already-satisfied and --blocked exclude each other";
  return remoteCodexCaller(deps)
    ? "--already-satisfied is not supported for a remote Codex Engineer"
    : null;
}

/** `devd done --card <id> [--blocked <reason>]`, with replaceable steps for tests. */
export const doneCommandWith =
  (hooks: BlockHooks) =>
  async (args: readonly string[], deps: CliDeps): Promise<number> => {
    const flags = parseFlags(
      args,
      {
        card: { type: "string" },
        blocked: { type: "string" },
        "already-satisfied": { type: "boolean" },
      },
      DoneFlags,
    );
    if (!flags.ok) {
      deps.err(`devd done: ${flags.error}\n${USAGE}`);
      return EXIT_USAGE;
    }
    const { card, blocked } = flags.value;
    const alreadySatisfied = flags.value["already-satisfied"] === true;
    const unusable = satisfiedRefusal(alreadySatisfied, blocked, deps);
    if (unusable !== null) {
      deps.err(`devd done: ${unusable}\n${USAGE}`);
      return EXIT_USAGE;
    }
    if (blocked !== undefined) {
      noticeOf(deps)('devd done --blocked is deprecated; use devd stuck "<reason>"\n');
      return blockCard("done", card, blocked, deps, hooks);
    }
    return finishCommand(card, alreadySatisfied, deps);
  };

/** The success form of `devd done`: finish the card, by its landing or as already satisfied. */
async function finishCommand(
  card: string,
  alreadySatisfied: boolean,
  deps: CliDeps,
): Promise<number> {
  if (remoteCodexCaller(deps)) return callCodexOutcome("codex-done", "done", card, deps);
  // The criteria to prove are the card's current ones; a plain done judges no criterion.
  if (alreadySatisfied) await refreshSessionCard(deps);
  const opened = openSessionDeps(deps, "done");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  try {
    const call = hqCallOf(deps);
    const doneDeps = call === null ? opened.value : { ...opened.value, ...hqBlockDeps(call, deps) };
    const req = {
      card,
      blocked: null,
      env: deps.env,
      ...(alreadySatisfied ? { alreadySatisfied } : {}),
    };
    return (await runDone("done", card, req, doneDeps, deps)) ? EXIT_OK : EXIT_FAIL;
  } finally {
    opened.value.store.close();
  }
}

/** `devd done --card <id> [--blocked <reason>]`. */
export const doneCommand = doneCommandWith({});

/** `devd done-handoff <id>`: internal, so not in devd's command list. */
export async function doneHandoffCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, {}, z.strictObject({}), z.tuple([z.string().min(1)]));
  if (!parsed.ok) {
    deps.err(`devd done-handoff: ${parsed.error}\n${HANDOFF_USAGE}`);
    return EXIT_USAGE;
  }
  const opened = openSessionDeps(deps, "done-handoff");
  if (!opened.ok) {
    deps.err(`${opened.error}\n`);
    return EXIT_USAGE;
  }
  const [handoffId] = parsed.value.positionals;
  try {
    const { store } = opened.value;
    const res = await runHandoff({ handoffId, env: deps.env }, { env: deps.env, ...opened.value });
    if (!res.ok) {
      deps.err(`devd done-handoff: ${describeDoneError(res.error)}\n`);
      // A replay, a lock failure or an in-session call says nothing about the real call.
      const silent = ["used", "inside", "lock", "secret"].includes(res.error.kind);
      const bound = store.getHandoff(handoffId);
      if (!silent && bound !== null && provesSession(bound, deps.env, store))
        store.appendEvent("done.handoff-failed", {
          handoff_id: handoffId,
          reason: describeDoneError(res.error),
        });
      return EXIT_FAIL;
    }
    const { card, outcome } = res.value;
    if (outcome.kind === "done" || outcome.kind === "blocked")
      for (const w of outcome.warnings) deps.err(`devd done-handoff: warning: ${w}\n`);
    deps.out(`${outcomeText(card, outcome)}\n`);
    store.appendEvent("done.handoff-completed", { handoff_id: handoffId });
    return EXIT_OK;
  } finally {
    opened.value.store.close();
  }
}
