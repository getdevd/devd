import crypto from "node:crypto";
import { cardRefSafe } from "../core/ids.ts";
import { err, ok, type Result } from "../core/result.ts";
import type { Store } from "../core/store.ts";
import {
  hashSessionSecret,
  newSessionSecret,
  SESSION_SECRET_VARIABLE,
} from "../sessions/secret.ts";

import { addressOf } from "../sessions/target.ts";

const OWNER = "owner";
const OPS = "ops";

/** Whether a caller address from `callerOf` is the operator: the owner, never a session. */
export function isOperator(from: string | null | undefined): boolean {
  return from === OWNER;
}

/** Who a call is from, and the addresses it owns: it may ack and list messages to these. */
export type Caller = {
  readonly from: string;
  readonly owned: readonly string[];
  readonly kind: "owner" | "session" | "key";
  /** The card of an HQ key; set only for kind `key`. */
  readonly card?: string;
};

/** How long an HQ-issued key is valid, from its `hq.key` event. */
export const HQ_KEY_MS = 4 * 60 * 60 * 1000;

/** The event kind that holds an HQ-issued key. Only `issueHqKey` writes it. */
export const HQ_KEY_EVENT = "hq.key";

/**
 * True when this call came in over a worker key. sshd sets `SSH_ORIGINAL_COMMAND` only when a
 * forced command runs, and only the worker keys have one. The gate passes only `DEVD_`
 * assignments, so a caller cannot unset or change it.
 */
export function workerKeyCall(env: Readonly<Record<string, string | undefined>>): boolean {
  const v = env.SSH_ORIGINAL_COMMAND;
  return v !== undefined && v !== "";
}

/**
 * Issues a key for one card to a worker that HQ starts devd work on. The event holds the hash
 * of the secret, never the secret.
 */
export function issueHqKey(
  store: Pick<Store, "appendEvent">,
  card: string,
): { readonly key: string; readonly secret: string } {
  const secret = newSessionSecret();
  const key = `k${crypto.randomBytes(8).toString("hex")}`;
  store.appendEvent(HQ_KEY_EVENT, { key, card, secret_hash: hashSessionSecret(secret) });
  return { key, secret };
}

/**
 * A session that ended with its own `done` or `blocked` outcome keeps its secret for the retry
 * of that outcome only (`retry`): the reply can be lost, and the repeat must still reach HQ.
 * Every other call from an ended session is refused, and so is any call from a session that was
 * stopped, timed out, went idle or exited by itself.
 */
const FINISHED: readonly string[] = ["done", "blocked"];

/**
 * The caller of a devd command. A session (DEVD_SESSION_ID) owns its session id and the
 * role address its row names (`em`, `tl:<project>`, `eng:<card>`); a call from outside
 * a session is from the owner. A session id counts only with the secret of that live
 * session: a missing or wrong secret, a row with no stored hash and an ended session are refused.
 */
export function callerOf(
  env: Readonly<Record<string, string | undefined>>,
  store: Store,
  opts: { readonly retry?: boolean; readonly late?: boolean } = {},
): Result<Caller, string> {
  const id = env.DEVD_SESSION_ID;
  if (id === undefined || id === "") return outsideSession(env, store);
  const row = store.getSession(id);
  if (row === null) return err(`DEVD_SESSION_ID ${id} is not a known session`);
  const secret = env[SESSION_SECRET_VARIABLE];
  const stored = store.sessionSecretHash(id);
  const refused = err(`${SESSION_SECRET_VARIABLE} does not match session ${id}`);
  if (secret === undefined || secret === "" || stored === null) return refused;
  const retried = opts.retry === true && FINISHED.includes(row.exit_reason ?? "");
  // A verify that outlives its session stores its result whatever the exit reason was.
  if (row.status === "gone" && !retried && opts.late !== true) return refused;
  if (hashSessionSecret(secret) !== stored) return refused;
  return ok({ from: row.session_id, owned: [row.session_id, addressOf(row)], kind: "session" });
}

/** A call with no session: an HQ key, a refused worker-key call, or the owner on HQ itself. */
function outsideSession(
  env: Readonly<Record<string, string | undefined>>,
  store: Store,
): Result<Caller, string> {
  const key = env.DEVD_HQ_KEY;
  if (key !== undefined && key !== "") return keyCaller(env, store, key);
  if (workerKeyCall(env)) return err("a call over a worker key needs a session or an HQ key");
  return ok({ from: OWNER, owned: [OWNER], kind: "owner" });
}

/** The caller of an HQ key: the newest `hq.key` event of the key, young enough, with its secret. */
function keyCaller(
  env: Readonly<Record<string, string | undefined>>,
  store: Store,
  key: string,
): Result<Caller, string> {
  const refused = err<string>(`${SESSION_SECRET_VARIABLE} does not match HQ key ${key}`);
  const event = store.eventWhere(HQ_KEY_EVENT, { key }, "newest");
  if (event === null) return err(`DEVD_HQ_KEY ${key} is not a known key`);
  if (store.now() - event.at >= HQ_KEY_MS) return err(`DEVD_HQ_KEY ${key} has expired`);
  const secret = env[SESSION_SECRET_VARIABLE];
  const hash = event.data.secret_hash;
  const card = event.data.card;
  if (secret === undefined || secret === "" || typeof hash !== "string" || typeof card !== "string")
    return refused;
  if (hashSessionSecret(secret) !== hash) return refused;
  return ok({ from: `key:${key}`, owned: [], kind: "key", card });
}

/** The part of a session row that names its parent. */
export type ParentKey = { readonly role: string; readonly project: string | null };

/**
 * The address a session talks to by default: an Engineer or a groomer to the TL of its
 * project, a TL to the EM (to ops when the operator split is on), the operator to em, the EM
 * to the lead. A call outside a session has none.
 */
export function parentOf(row: ParentKey | null, operatorOn = false): string | null {
  if (row === null) return null;
  switch (row.role) {
    case "engineer":
    case "groomer":
      return row.project === null ? null : `tl:${row.project}`;
    case "tl":
      return operatorOn ? OPS : "em";
    case "operator":
      return "em";
    case "em":
      return "lead";
    default:
      return null;
  }
}

/** The session row of a caller, or null for the owner outside a session. */
export function parentRowOf(caller: Caller, store: Store): ParentKey | null {
  return caller.from === OWNER ? null : store.getSession(caller.from);
}

/**
 * Turns the bare role `tl` into `tl:<project>` for the project of the calling session.
 * A caller that is not a session, or whose row has no project, gets an error. Any other
 * address is returned unchanged.
 */
export function resolveRole(to: string, caller: Caller, store: Store): Result<string, string> {
  if (to !== "tl") return ok(to);
  // `owner` is the caller outside a session, even if a session row has that id.
  const project = caller.from === OWNER ? null : (store.getSession(caller.from)?.project ?? null);
  return project === null ? err("tl needs a project; use tl:<project>") : ok(`tl:${project}`);
}

/**
 * Checks a message address. The role addresses are literal: `tl:<project>` needs a
 * configured project (or a session of it), `eng:<card>` a card id. A role without a live
 * session is valid, since the message waits for it. A session id must be a known session.
 */
export function checkAddress(
  to: string,
  store: Store,
  projects: readonly string[],
): Result<string, string> {
  if (to === OWNER || to === "em" || (to === OPS && store.operatorOn)) return ok(to);
  // `auto:` is the sender address of the poll answerer; nobody may send to it.
  if (to.startsWith("auto:")) return err(`${to} is not an address to send to`);
  if (to.startsWith("tl:")) {
    const project = to.slice(3);
    const known =
      projects.includes(project) ||
      store.listSessions().some((s) => s.role === "tl" && s.project === project);
    return known ? ok(to) : err(`no project named ${project}`);
  }
  if (to.startsWith("ver:"))
    return cardRefSafe(to.slice(4)).success ? ok(to) : err(`${to} does not name a card`);
  if (to.startsWith("eng:")) {
    return cardRefSafe(to.slice(4)).success ? ok(to) : err(`${to} does not name a card`);
  }
  return store.getSession(to) === null ? err(`no role or session ${to}`) : ok(to);
}

/**
 * The addresses `devd messages` lists for `key`: a session id means the id and the role
 * address that session owns; a role address means itself and the ids of its sessions.
 */
export function addressesOf(
  key: string,
  store: Store,
  projects: readonly string[],
): Result<readonly string[], string> {
  const row = store.getSession(key);
  if (row !== null) return ok([row.session_id, row.name]);
  const role = checkAddress(key, store, projects);
  if (!role.ok) return role;
  const ids = store
    .listSessions()
    .filter((s) => s.name === key)
    .map((s) => s.session_id);
  return ok([key, ...ids]);
}

/**
 * The ids of the unacked tells to `caller` from its own TL. The sender is stored either as the
 * role address `tl:<project>` or as the id of a TL session of that project. None for the owner.
 */
export function unackedTlTells(store: Store, caller: Caller): number[] {
  if (caller.from === OWNER) return [];
  const project = store.getSession(caller.from)?.project ?? null;
  const tl = parentOf(store.getSession(caller.from));
  if (project === null || tl === null || !tl.startsWith("tl:")) return [];
  return store
    .pendingMessages(caller.owned)
    .filter((m) => {
      if (m.type !== "message") return false;
      if (m.from_addr === tl) return true;
      const sender = store.getSession(m.from_addr);
      return sender?.role === "tl" && sender.project === project;
    })
    .map((m) => m.id);
}

/** The same for the calling session of `env` on this store; none when the caller is refused. */
export function unackedTlTellsOf(
  env: Readonly<Record<string, string | undefined>>,
  store: Store,
): number[] {
  const caller = callerOf(env, store);
  return caller.ok ? unackedTlTells(store, caller.value) : [];
}
