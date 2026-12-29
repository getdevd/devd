/** The parts every send-site test shares: a real in-memory store and the rows a site stored. */
import { FakeClock } from "../../../src/core/clock.ts";
import { type NewSession, Store } from "../../../src/core/store.ts";

export const NOW = 1_800_000_000_000;

/** What one stored row must look like: its kind, its recipient, and pending or a record. */
export type Row = { kind: string | null; to: string; state: "pending" | "record" | "read" };

/** One send site: the id the source search gives it, what it stores, and how to run it. */
export type Site = {
  id: string;
  rows: readonly Row[];
  /** The kinds the site stores, when the code around it stores other rows too. */
  only?: string | readonly string[];
  run: () => Promise<Ran> | Ran;
};

export function memoryStore(clock = new FakeClock(NOW)): Store {
  const opened = Store.open(":memory:", clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  return opened.value;
}

export const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Inserts a running session row; `over` sets the role, the name and the rest. */
export function addSession(
  store: Store,
  over: Partial<Parameters<Store["insertSession"]>[0]> & { n: number },
): NewSession {
  const { n, ...rest } = over;
  const row: Parameters<Store["insertSession"]>[0] = {
    session_id: ID(n),
    name: `s${n}`,
    role: "engineer",
    card_id: null,
    project: "p",
    machine: "hq",
    runtime: "claude",
    handle: ID(n),
    cwd: "/w",
    status: "running",
    started_at: NOW - 3_600_000,
    ...rest,
  };
  store.insertSession(row);
  return row;
}

/** The rows stored after message `after`, as the kind, recipient and state a site must give. */
export function rowsAfter(store: Store, after: number): Row[] {
  const out: Row[] = [];
  for (let id = after + 1; id <= store.maxMessageId(); id++) {
    const m = store.getMessage(id);
    if (m === null) continue;
    out.push({
      kind: m.message_kind ?? null,
      to: m.to_addr,
      state: m.quiet === 1 ? "record" : m.acked_at === null ? "pending" : "read",
    });
  }
  return out;
}

/** A site that ran on `store`: what it stored after message `after`. */
export type Ran = { store: Store; after: number };
