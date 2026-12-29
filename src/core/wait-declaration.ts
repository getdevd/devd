import { parseStopCondition, type StopCondition, stopConditionField } from "./wait-until.ts";

/** The part of a session row that a declared wait is read from. */
export type WaitDeclaration = {
  readonly session_id: string;
  readonly card_id: string | null;
  readonly wait_reason?: string | null | undefined;
  readonly wait_started_at?: number | null | undefined;
  readonly wait_minutes?: number | null | undefined;
  readonly wait_until?: string | null | undefined;
};

/** When the declared duration ends, or null when it stated none. */
function waitDeadline(row: WaitDeclaration): number | null {
  if (row.wait_started_at == null || row.wait_minutes == null) return null;
  return row.wait_started_at + row.wait_minutes * 60_000;
}

/** The typed condition of the declaration, or null. */
const waitCondition = (row: WaitDeclaration): StopCondition | null =>
  parseStopCondition(row.wait_until ?? "");

/** True when the declaration is a stop condition: it has a typed condition or a duration. */
export const isStopCondition = (row: WaitDeclaration): boolean =>
  waitCondition(row) !== null || waitDeadline(row) !== null;

/** The data of one `tick.wait-stop` event for the declaration. */
export function waitStopData(
  row: WaitDeclaration,
  project: string,
  rule: string,
): Record<string, string | number | boolean | null | { kind: string; ref: string }> {
  const condition = waitCondition(row);
  return {
    session: row.session_id,
    card: row.card_id,
    project,
    until: waitDeadline(row),
    reason: row.wait_reason ?? null,
    started: row.wait_started_at ?? null,
    rule,
    ...(condition === null ? {} : { condition: stopConditionField(condition) }),
  };
}
