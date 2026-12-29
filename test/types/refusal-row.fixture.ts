/**
 * A type-check fixture: never executed. A refusal table row with no cause code or no
 * remedy kind must not compile; each @ts-expect-error must meet a type error, else tsc
 * fails with TS2578 and the lint gate fails.
 */
import { NONE, type RefusalEntry } from "../../src/core/refusal.ts";

export const rows: readonly RefusalEntry[] = [
  { cause: "t.ok", remedy: NONE, valid: "a", next: "b" },
  // @ts-expect-error a row has no cause code
  { remedy: NONE, valid: "a", next: "b" },
  // @ts-expect-error a row has no remedy
  { cause: "t.no-remedy", valid: "a", next: "b" },
  // @ts-expect-error a remedy kind is one of self, card-edit, config, none
  { cause: "t.bad", remedy: { kind: "other" }, valid: "a", next: "b" },
  // @ts-expect-error a card-edit remedy names its edit
  { cause: "t.edit", remedy: { kind: "card-edit" }, valid: "a", next: "b" },
];
