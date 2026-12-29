/**
 * A type-check fixture: never executed. The lint gate's tsc checks it (tsconfig covers
 * test/**). Each @ts-expect-error must meet a type error; if the branded ids ever
 * became assignable to one another, the directive would be unused and tsc fails with
 * TS2578, so the lint gate fails.
 */
import type { CardId, LinearId, SessionId } from "../../src/core/ids.ts";

const takesSession = (id: SessionId) => id;

export function idsDoNotMix(card: CardId, linear: LinearId, session: SessionId): SessionId[] {
  return [
    // @ts-expect-error a CardId is not a SessionId
    takesSession(card),
    // @ts-expect-error a LinearId is not a SessionId
    takesSession(linear),
    // @ts-expect-error a plain string is not a SessionId
    takesSession("raw"),
    takesSession(session),
  ];
}
