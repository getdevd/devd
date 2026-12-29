/** What each role may do: an EM does what a TL does, a TL what an Engineer does. */
const RANK: Readonly<Record<string, number>> = { engineer: 1, tl: 2, em: 3, operator: 3 };

/**
 * True when a session of role `have` may do an action meant for role `need`.
 * An unknown or missing role passes nothing. The owner is not a role: a call
 * outside a session is the owner, and the caller decides that before it asks here.
 */
export function mayActAs(have: string | null | undefined, need: "engineer" | "tl" | "em"): boolean {
  const mine = have === null || have === undefined ? undefined : RANK[have];
  const wanted = RANK[need];
  return mine !== undefined && wanted !== undefined && mine >= wanted;
}

/**
 * True for the session at em while the operator split is on: it is the chief of staff, which
 * runs no operations. Commands meant for the EM refuse it, as they refuse any role that is not an EM.
 */
export function isChiefOfStaff(role: string | null | undefined, operatorOn: boolean): boolean {
  return role === "em" && operatorOn;
}

/**
 * True for the chief of staff that has no operator session to do the manager's acts: the
 * operator split is on and the chief of staff is not the only standing session. The refusals of
 * those acts ask this, so that a chief of staff that is alone (`chiefAlone`) may do them.
 */
export function chiefWithoutPowers(
  role: string | null | undefined,
  operatorOn: boolean,
  alone: boolean,
): boolean {
  return isChiefOfStaff(role, operatorOn) && !alone;
}

/** True for the EM session and for the operator session, which does the EM's work when the split is on. */
export function isEmRole(role: string | null | undefined): boolean {
  return role === "em" || role === "operator";
}

/**
 * True when a caller of `role` may answer a blocker: the owner (`"owner"`, a call outside a
 * session) and an EM role that is not the chief of staff. The one rule of `devd blocker answer`
 * and of the holder that a blocker may be given.
 */
export function mayAnswerBlocker(role: string | null | undefined, operatorOn: boolean): boolean {
  return role === "owner" || (isEmRole(role) && !isChiefOfStaff(role, operatorOn));
}
