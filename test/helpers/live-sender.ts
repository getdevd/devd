import type { Store } from "../../src/core/store.ts";

/**
 * Gives an `eng:<card>` sender a running session, as a live Engineer that asks has. Other
 * addresses are left as they are.
 */
export function liveSender(store: Store, from: string): void {
  if (!from.startsWith("eng:")) return;
  if (store.listSessions().some((s) => s.name === from && s.status !== "gone")) return;
  const card = from.slice(4);
  store.insertSession({
    session_id: crypto.randomUUID(),
    name: from,
    role: "engineer",
    card_id: card,
    project: "devd",
    machine: "hq",
    runtime: "claude",
    handle: `h-${card}`,
    cwd: "/w",
    status: "running",
    started_at: 0,
  });
}
