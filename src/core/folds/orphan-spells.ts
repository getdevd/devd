import {
  decodeWith,
  type FoldDef,
  isNumber,
  isString,
  mapOf,
  record,
} from "../fold-state.parser.ts";

/** An open orphan spell: the time and reason of its newest seen event. */
export type Spell = { readonly at: number; readonly reason: string };

const isSpell = record<Spell>({ at: isNumber, reason: isString });

const textOf = (data: Readonly<Record<string, unknown>>, field: string): string | null => {
  const v = data[field];
  return typeof v === "string" ? v : null;
};

/** The open spells (a seen event with no newer clear) by machine, then by session. */
export const orphanSpellsFold: FoldDef<Map<string, Map<string, Spell>>> = {
  name: "orphan-spells",
  version: 1,
  kinds: ["tick.orphan-seen", "tick.orphan-clear"],
  init: () => new Map(),
  step(open, e) {
    const machine = textOf(e.data, "machine");
    const session = textOf(e.data, "session");
    if (machine === null || session === null) return;
    const spells = open.get(machine) ?? new Map<string, Spell>();
    if (e.kind === "tick.orphan-seen")
      spells.set(session, { at: e.at, reason: textOf(e.data, "reason") ?? "" });
    else spells.delete(session);
    open.set(machine, spells);
  },
  encode: (open) => open,
  decode: decodeWith("orphan-spells", mapOf(isString, mapOf(isString, isSpell))),
};
