import type { FoldDef } from "../fold-state.parser.ts";
import { cardRevsFold } from "./card-revs.ts";
import { closeoutsFold } from "./closeouts.ts";
import { endedCardsFold } from "./ended-cards.ts";
import { escalationsFold } from "./escalations.ts";
import { goneChecksFold } from "./gone-checks.ts";
import { landingsFold } from "./landings.ts";
import { orphanChecksFold } from "./orphan-checks.ts";
import { orphanSpellsFold } from "./orphan-spells.ts";
import { ownerPushesFold } from "./owner-pushes.ts";
import { pushClassesFold } from "./push-classes.ts";
import { resumesFold } from "./resumes.ts";
import { sessionExitsFold } from "./session-exits.ts";
import { tlWakesFold } from "./tl-wakes.ts";
import { unsetKeysFold } from "./unset-keys.ts";

/** Every stored fold. The poll brings each up to date once per run. */
export const ALL_FOLDS: readonly FoldDef<unknown>[] = [
  unsetKeysFold,
  orphanSpellsFold,
  orphanChecksFold,
  closeoutsFold,
  landingsFold,
  escalationsFold,
  ownerPushesFold,
  pushClassesFold,
  sessionExitsFold,
  resumesFold,
  goneChecksFold,
  cardRevsFold,
  tlWakesFold,
  endedCardsFold,
];
