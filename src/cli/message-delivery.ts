import { basename, join, resolve } from "node:path";
import {
  apiKeyEnvOf,
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  pushMaxPerHour,
} from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { spawnDetached } from "../core/run.ts";
import { describeStoreError, type MessageRow, type SessionRow, Store } from "../core/store.ts";
import { POINTER_PUSHED, pointsToPane, recoverFor, runnerOf } from "../sessions/lifecycle.ts";
import { CREDENTIAL_VARIABLES, passedEnv } from "../sessions/runner.ts";
import { waitRunning } from "../sessions/wait-lock.ts";
import { isSettled } from "../sessions/wake.ts";
import { dueFor } from "../tick/message-wake.ts";
import { trackerKey } from "../trackers/key.ts";
import { type CliDeps, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { typeIntoRow, wakePointer } from "./pane-typing.ts";
import { openSessionDeps } from "./sessions.ts";

export type Opened = {
  readonly store: Store;
  readonly projects: readonly string[];
  readonly config: Config;
  readonly maxPerHour: number;
};

/** Opens the store and reads the project names; the caller closes the store. */
export function open(deps: CliDeps, command: string): Opened | string {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) return describeConfigError(config.error);
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) return `devd ${command}: ${describeStoreError(store.error)}`;
  return {
    store: store.value,
    projects: Object.keys(config.value.projects ?? {}),
    config: config.value,
    maxPerHour: pushMaxPerHour(config.value),
  };
}

/**
 * The detached child gets the caller's safe environment and the configured tracker key only
 * when this message targets an Engineer. The key is not added to arguments or output.
 */
type RecoveryCredential = { readonly name: string; readonly value: string | null };

const TARGET_TRACKER_KEY_UNAVAILABLE =
  "target tracker key is unavailable; set the configured key and run devd tick to resume";

const RECOVERY_FORBIDDEN_KEYS = new Set([
  ...CREDENTIAL_VARIABLES,
  "DEVD_SESSION_ID",
  "DEVD_SESSION_SECRET",
  "DEVD_ROLE",
  "DEVD_CARD",
  "DEVD_PROJECT",
  "DEVD_WORKTREE",
  "DEVD_WORKTREES",
  "DEVD_HANDOFF_SESSION_ID",
  "DEVD_HANDOFF_ROLE",
  "DEVD_HANDOFF_CARD",
]);

/** The configured tracker key for the current Engineer targeted by this durable tell. */
function recoveryCredential(
  id: number,
  address: string,
  env: CliDeps["env"],
  clock: CliDeps["clock"],
): RecoveryCredential | null {
  try {
    const home = devdHome(env);
    const config = loadConfig(join(home, "config.json"));
    if (!config.ok) return null;
    const opened = Store.openIn(home, config.value, clock);
    if (!opened.ok) return null;
    try {
      const message = opened.value.getMessage(id);
      if (
        message === null ||
        message.type !== "message" ||
        message.to_addr !== address ||
        message.acked_at !== null
      )
        return null;
      const named = opened.value
        .listSessions()
        .filter((row) => row.name === address || row.session_id === address);
      const session = named.find((row) => row.status !== "gone") ?? named.at(-1);
      if (session?.role !== "engineer" || session.project === null) return null;
      const connectionName = config.value.projects?.[session.project]?.connection;
      if (connectionName === undefined) return null;
      const keyName = apiKeyEnvOf(config.value.connections?.[connectionName]);
      if (keyName === null) return null;
      if (RECOVERY_FORBIDDEN_KEYS.has(keyName)) return { name: keyName, value: null };
      const read = trackerKey(config.value, keyName, { kind: "env", env });
      return { name: keyName, value: read.ok ? read.value.value : null };
    } finally {
      opened.value.close();
    }
  } catch {
    return null;
  }
}

export function detachedRecoveryEnv(
  id: number,
  address: string,
  env: CliDeps["env"],
  clock: CliDeps["clock"],
): Record<string, string> {
  const safeEnv = passedEnv(env);
  const credential = recoveryCredential(id, address, env, clock);
  return credential === null || credential.value === null
    ? safeEnv
    : { ...safeEnv, [credential.name]: credential.value };
}

/** Start the current entry point with the child's safe, target-specific recovery environment. */
export function detachRecovery(
  id: number,
  address: string,
  env: CliDeps["env"],
  clock: CliDeps["clock"],
  onCredentialUnavailable?: () => void,
  launch: typeof spawnDetached = spawnDetached,
): void {
  const credential = recoveryCredential(id, address, env, clock);
  if (credential !== null && credential.value === null) {
    onCredentialUnavailable?.();
    return;
  }
  const source = basename(process.execPath).startsWith("bun");
  const entry = Bun.argv[1];
  if (source && entry === undefined) throw new Error("missing source entrypoint");
  const args =
    source && entry !== undefined
      ? [process.execPath, resolve(entry), "tell-recover", String(id)]
      : [process.execPath, "tell-recover", String(id)];
  const safeEnv = passedEnv(env);
  if (credential !== null && credential.value !== null) safeEnv[credential.name] = credential.value;
  if (safeEnv.HOME === undefined) throw new Error("missing HOME");
  launch(args, { env: safeEnv, cwd: safeEnv.HOME }).unref();
}

/** Internal child entry point: best-effort push, then recover this still-unacked tell. */
export async function recoverMessageCommand(
  args: readonly string[],
  deps: CliDeps,
): Promise<number> {
  const id = Number(args[0]);
  if (args.length !== 1 || !Number.isSafeInteger(id) || id <= 0) return EXIT_USAGE;
  const reportFailure = (detail = "") => {
    try {
      const home = devdHome(deps.env);
      const config = loadConfig(join(home, "config.json"));
      const path = config.ok
        ? (config.value.log_path ?? join(home, "devd.log"))
        : join(home, "devd.log");
      new JsonlFileLogger(path, deps.clock).log({
        kind: "message",
        level: "warn",
        text: `tell recovery failed for message ${id}${detail}`,
      });
    } catch {
      // A failed log write cannot change the durable message or recover the recipient.
    }
  };
  try {
    const opened = open(deps, "tell-recover");
    if (typeof opened === "string") {
      reportFailure();
      return EXIT_OK;
    }
    const message = opened.store.getMessage(id);
    opened.store.close();
    if (message === null || message.type !== "message" || message.acked_at !== null) return EXIT_OK;
    const credential = recoveryCredential(id, message.to_addr, deps.env, deps.clock);
    if (credential !== null && credential.value === null) {
      const warning = TARGET_TRACKER_KEY_UNAVAILABLE;
      reportFailure(`; ${warning}`);
      deps.err(`devd tell-recover: warning: ${warning} (message ${id} remains queued)\n`);
      return EXIT_OK;
    }
    await notifyStored({ ...deps, err: () => reportFailure() }, "tell", message.to_addr, id);
  } catch {
    reportFailure();
  }
  return EXIT_OK;
}

/**
 * Starts the session a stored message is for, when it is gone or idle. A failure only
 * prints a warning: the message is stored and a later `devd sessions` tries again.
 */
export async function deliver(deps: CliDeps, command: string, to: string): Promise<void> {
  const opened0 = open(deps, command);
  if (typeof opened0 === "string") return;
  const needed = opened0.store
    .listSessions()
    .some(
      (r) =>
        (r.name === to || r.session_id === to) && (r.status === "gone" || r.idle_since !== null),
    );
  opened0.store.close();
  if (!needed) return;
  // A tick pass holds the sessions lock, so a wait on it here cannot finish. The message
  // is stored; a later `devd sessions` recovers the session.
  if (deps.noRecover === true) return;
  // HQ recovers sessions; a worker opens no deps and no lock for it.
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (config.ok && config.value.hq !== undefined) return;
  const opened = openSessionDeps(deps, command);
  if (!opened.ok) {
    deps.err(`devd ${command}: warning: not resumed: ${opened.error}\n`);
    return;
  }
  try {
    for (const w of await (deps.recoverFor ?? recoverFor)(to, opened.value, deps.env))
      deps.err(`devd ${command}: warning: ${w}\n`);
  } catch (e) {
    deps.err(`devd ${command}: warning: not resumed: ${e instanceof Error ? e.message : e}\n`);
  } finally {
    opened.value.store.close();
  }
}

/**
 * Types the pointer of the stored message `id` into the prompt of an idle EM or TL, so it
 * is a legacy explicit recovery primitive. It takes no sessions lock and ignores `noRecover`. Only
 * a live EM or TL with `idle_since` set, no running wait and an unsettled message gets it;
 * the pane checks of `typeIntoRow` refuse a busy pane. A typed pointer is recorded, so the
 * poll backstop skips the message. The message stays unacked until the recipient acknowledges it.
 * Best-effort: a refusal only leaves the message to the poll.
 */
export async function pushIdle(
  deps: CliDeps,
  command: string,
  to: string,
  id: number,
): Promise<void> {
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (config.ok && config.value.hq !== undefined) return;
  if (to === "owner" && !config.ok) return;
  // A cheap look first: no runner is made for a target that gets no pointer.
  if (!hasPushTarget(deps, command, to, id, join(home, "waits"))) return;
  const opened = openSessionDeps(deps, command);
  if (!opened.ok) return;
  const { store } = opened.value;
  try {
    const msg = store.getMessage(id);
    if (msg === null) return;
    const found = pushTarget(store, to, msg, join(home, "waits"));
    if (found === null) return;
    // A message that is not due waits for the tick; only a due one is pushed now, by the
    // same rule that the tick, the prompt hook and `inbox --wait` use.
    if (config.ok && dueFor(found, [msg], config.value, deps.clock.now()).length === 0) return;
    const text = pushText(store, found, msg);
    const res = await typeIntoRow(
      deps,
      store,
      runnerOf(found, opened.value),
      found,
      [to],
      [],
      text,
    );
    if (res === null) store.appendEvent(POINTER_PUSHED, { message: id });
  } catch (e) {
    deps.err(`devd ${command}: warning: not typed: ${e instanceof Error ? e.message : e}\n`);
  } finally {
    store.close();
  }
}

/** The pointer text for `msg` and the other pending messages of `found` that get a pointer. */
function pushText(store: Store, found: SessionRow, msg: MessageRow): string {
  const others = store
    .pendingMessages([found.name, found.session_id])
    .filter(
      (m) =>
        m.id !== msg.id && !isSettled(found, m, store) && pointsToPane(found, m, store.operatorOn),
    );
  return wakePointer(
    others.concat(msg).sort((a, b) => a.id - b.id),
    store,
  );
}

/** Whether the stored message `id` has a target that gets the pointer; opens only the store. */
function hasPushTarget(
  deps: CliDeps,
  command: string,
  to: string,
  id: number,
  waitsDir: string,
): boolean {
  const look = open(deps, command);
  if (typeof look === "string") return false;
  try {
    const msg = look.store.getMessage(id);
    return msg !== null && pushTarget(look.store, to, msg, waitsDir) !== null;
  } finally {
    look.store.close();
  }
}

/** The live idle EM or TL row that should get the pointer of `msg` now, or null. */
function pushTarget(
  store: Store,
  to: string,
  msg: MessageRow,
  waitsDir: string,
): SessionRow | null {
  const rows = store.listSessions();
  const found =
    to === "owner"
      ? rows.find((r) => r.role === "em" && r.status !== "gone")
      : (rows.find((r) => r.session_id === to) ??
        rows.find((r) => r.name === to && r.status !== "gone"));
  if (found === undefined || found.status === "gone" || found.idle_since === null) return null;
  if (found.role !== "tl" && found.role !== "em" && found.role !== "operator") return null;
  if (!pointsToPane(found, msg, store.operatorOn)) return null;
  if (waitRunning(waitsDir, found.session_id) || isSettled(found, msg, store)) return null;
  return found;
}

async function notifyStored(deps: CliDeps, command: string, to: string, id: number): Promise<void> {
  for (const attempt of [() => pushIdle(deps, command, to, id), () => deliver(deps, command, to)]) {
    try {
      await attempt();
    } catch (e) {
      deps.err(
        `devd ${command}: warning: notification deferred: ${e instanceof Error ? e.message : e}\n`,
      );
    }
  }
}
