import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { unmetOwnerNeeds } from "../core/owner-need.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { ownedBy } from "../sessions/target.ts";

/** The state of one incident between passes: when it began, how many passes held it, when it was last raised. */
const IncidentState = z.strictObject({
  since: z.number().int().nonnegative(),
  passes: z.number().int().nonnegative(),
  raised_at: z.number().int().nonnegative().nullable(),
});
export type IncidentState = z.infer<typeof IncidentState>;

/** What a restarted chief of staff session needs to carry on. Code writes it; no model does. */
export const CosHandoff = z.strictObject({
  /** The time of the last loop, epoch ms; null before the first. */
  loop_at: z.number().int().nonnegative().nullable(),
  /** The id of the last digest message sent to the owner. */
  digest_id: z.number().int().nonnegative().nullable(),
  /** The highest inbox message id the session acked. */
  inbox_cursor: z.number().int().nonnegative(),
  owner_need_ids: z.array(z.number().int()),
  /** The names of the incidents that hold now. */
  incidents: z.array(z.string()),
  /** The pass-to-pass bookkeeping of the incident list. */
  incident_state: z.record(z.string(), IncidentState),
});
export type CosHandoff = z.infer<typeof CosHandoff>;

/** The handoff file of the chief of staff in the devd home. */
export const cosHandoffPath = (home: string): string => join(home, "chief-of-staff-handoff.json");

/** The stored handoff, or null when there is none or it does not parse. */
export function readCosHandoff(home: string): CosHandoff | null {
  try {
    const parsed = CosHandoff.safeParse(JSON.parse(readFileSync(cosHandoffPath(home), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Writes the handoff through a temp file and a rename, so a reader never sees half of it. */
export function writeCosHandoff(home: string, handoff: CosHandoff): void {
  const file = cosHandoffPath(home);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(handoff, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

/** The highest id among the messages that `em` has acked. */
function ackedCursor(store: Store, em: SessionRow | null): number {
  const addrs = em === null ? ["em"] : ownedBy(em);
  return store
    .messagesOf(addrs)
    .reduce((top, m) => (m.acked_at !== null && m.id > top ? m.id : top), 0);
}

/** The handoff of the store's state now. */
export function cosHandoffOf(
  store: Store,
  em: SessionRow | null,
  at: {
    readonly loopAt: number | null;
    readonly digestId: number | null;
    readonly incidents: readonly string[];
    readonly state: Record<string, IncidentState>;
  },
): CosHandoff {
  return {
    loop_at: at.loopAt,
    digest_id: at.digestId,
    inbox_cursor: ackedCursor(store, em),
    owner_need_ids: unmetOwnerNeeds(store).map((n) => n.id),
    incidents: [...at.incidents],
    incident_state: at.state,
  };
}
