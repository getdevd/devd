import { join } from "node:path";
import { devdHome, loadConfig } from "../core/config.ts";
import type { MessageRow, Store } from "../core/store.ts";
import type { Caller } from "../messages/address.ts";
import { ownerNote, ownerPushOf } from "../messages/render.ts";
import type { CliDeps } from "./deps.ts";

/**
 * How `devd inbox` shortens a line for its reader: a sender that is a known session id
 * prints as the session's name, and ` -> <to>` is left out when `to` is the reader's own.
 */
export type Reader = {
  readonly names: ReadonlyMap<string, string>;
  readonly owned: readonly string[];
  /** Set for the EM's inbox: whether it pushes each pending row to the owner (see `ownerNote`). */
  readonly ownerPush?: (m: MessageRow) => boolean;
  /** True for an ask that the block decider decides now: its line says so. */
  readonly decided?: (m: MessageRow) => boolean;
};

function messageLine(m: MessageRow, reader?: Reader): string {
  const reply = m.reply_to === null ? "" : ` re ${m.reply_to}`;
  const acked = m.acked_at === null ? "" : " [acked]";
  const from = reader?.names.get(m.from_addr) ?? m.from_addr;
  const to = reader?.owned.includes(m.to_addr) === true ? "" : ` -> ${m.to_addr}`;
  const push = reader?.ownerPush;
  const note = m.to_addr === "owner" && push !== undefined ? ` ${ownerNote(m, push(m))}` : "";
  const decided = reader?.decided?.(m) === true ? " [decided by the block decider now]" : "";
  return `${m.id}  ${m.type}${reply}  ${from}${to}${acked}${decided}${note}  ${m.text}`;
}

export function listing(
  rows: readonly (MessageRow & { from_parent?: boolean })[],
  json: boolean,
  reader?: Reader,
): string {
  if (json) return `${JSON.stringify({ messages: rows }, null, 2)}\n`;
  const lines = rows.map((m) => messageLine(m, reader));
  return lines.length === 0 ? "no messages\n" : `${lines.join("\n")}\n`;
}

/**
 * How `devd inbox` names senders for `caller`. When the EM reads the owner address, it also
 * says whether the EM pushes each row to the owner, by the owner's quiet hours.
 */
export function readerOf(store: Store, caller: Caller, deps: CliDeps): Reader {
  const names = new Map(store.listSessions().map((s) => [s.session_id, s.name]));
  const emReadsOwner =
    store.getSession(caller.from)?.role === "em" && store.emReadsOwnerAfter() !== null;
  if (!emReadsOwner) return { names, owned: caller.owned };
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  const ownerPush = ownerPushOf(store, config.ok ? config.value : {}, deps.clock.now());
  return { names, owned: caller.owned, ownerPush };
}
