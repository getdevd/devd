/**
 * The engine-neutral seam for token usage. Each engine adapter turns a session into the same
 * `TurnUsage` records; no other module reads engine-specific files.
 */

/** One counted model turn. Counts are non-negative integers; `at` is epoch ms or null. */
export interface TurnUsage {
  readonly runtime: string;
  readonly model: string | null;
  readonly at: number | null;
  readonly input: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly output: number;
}

/** The part of a session row an adapter needs. */
interface UsageSession {
  readonly session_id: string;
  /** The conversation of a restart after a context-limit stop; its transcript counts too. */
  readonly conversation_id?: string | undefined;
  readonly runtime: string;
}

export interface UsageSource {
  readonly runtime: string;
  /** The session's turns; null when its usage is unavailable (the report marks it unpriced). */
  turns(session: UsageSession): TurnUsage[] | null;
}

const registry = new Map<string, UsageSource>();

/** Registers an adapter for its runtime; a later one for the same runtime replaces it. */
export function registerUsageSource(source: UsageSource): void {
  registry.set(source.runtime, source);
}

/** The adapter for a session's runtime; null when none is registered. */
export function usageSourceFor(runtime: string): UsageSource | null {
  return registry.get(runtime) ?? null;
}

/** Removes the adapter of a runtime (used by tests). */
export function unregisterUsageSource(runtime: string): void {
  registry.delete(runtime);
}
