import type { z } from "zod";

/** The form of an event kind: lowercase words, optionally dotted. */
export const EVENT_KIND = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;

/** An event row as the `EventRow` schema of the store gives it. */
export type ParsedEventRow = {
  id: number;
  at: number;
  kind: string;
  data: Record<string, z.core.util.JSONType>;
};

/** True when `EventData` keeps `v` as it is: JSON with finite numbers and no `__proto__` key. */
function plainJson(v: unknown): boolean {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(plainJson);
  if (typeof v !== "object") return false;
  for (const [k, x] of Object.entries(v)) if (k === "__proto__" || !plainJson(x)) return false;
  return true;
}

/** The parsed data text of an event when it is a plain JSON object, else null. */
function eventData(text: string): ParsedEventRow["data"] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return plainJson(parsed) ? (parsed as ParsedEventRow["data"]) : null;
}

/**
 * The event row as `EventRow` parses it, checked by hand, or null when any check fails: exactly
 * the keys `id`, `at`, `kind` and `data`, a positive safe integer id, a non-negative safe
 * integer time, a kind of the right form, and data text that is a plain JSON object.
 */
export function fastEventRow(row: unknown): ParsedEventRow | null {
  if (typeof row !== "object" || row === null || Object.keys(row).length !== 4) return null;
  if (!("id" in row && "at" in row && "kind" in row && "data" in row)) return null;
  const { id, at, kind, data } = row;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) return null;
  if (typeof kind !== "string" || !EVENT_KIND.test(kind)) return null;
  if (typeof data !== "string") return null;
  const parsed = eventData(data);
  return parsed === null ? null : { id, at, kind, data: parsed };
}
