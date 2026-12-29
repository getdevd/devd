/**
 * Finds the models that have no price row and words the one question to the owner. Pure: it
 * reads the first turn of each model and the price rows. It never makes a rate: a model with no
 * row stays unpriced until the owner's answer becomes rows.
 */
import type { Config, PriceRow } from "../core/config.ts";
import { registryRow, tableRowFor, utcDate } from "./prices.ts";
import { providerOf } from "./provider.ts";

/** The model name of an entry that no model produced: it is not a turn. */
const SYNTHETIC_MODEL = "<synthetic>";

/** The first counted turn of one tool and model. */
export interface FirstUse {
  readonly tool: string | null;
  readonly model: string;
  /** Epoch ms of the model's first turn. */
  readonly at: number;
}

/** A model whose first turn no price row covers. */
export interface NewModel {
  readonly provider: string;
  readonly model: string;
  /** The UTC date of the first turn: the date the owner's rows must carry. */
  readonly first_date: string;
}

/** The key of a model for the "ask once" record. */
export const newModelKey = (m: Pick<NewModel, "provider" | "model">): string =>
  `${m.provider}/${m.model}`;

/**
 * The models whose provider and model have no row dated on or before their first turn. A model
 * whose `model_registry` entry sets a price is priced by it, so it is not new; an entry with no
 * price counts as no registry price, so the table decides.
 */
export function newModels(
  first: readonly FirstUse[],
  rows: readonly PriceRow[],
  config: Config,
): NewModel[] {
  const out: NewModel[] = [];
  for (const f of first) {
    if (f.model === SYNTHETIC_MODEL) continue;
    const tool = f.tool ?? "claude";
    const provider = providerOf(tool, config);
    const registered = registryRow(config, tool, provider, f.model);
    if (registered) continue;
    const date = utcDate(f.at);
    if (tableRowFor(rows, provider, f.model, date) !== null) continue;
    out.push({ provider, model: f.model, first_date: date });
  }
  return out;
}

/** The text of the need: where the price is published and the four rates, and the command that adds them. */
export function newModelNeedText(m: NewModel): string {
  return (
    `Model ${m.model} (${m.provider}) has no price row, so its sessions are unpriced. ` +
    `Tell the EM where this price is published and the four rates in USD per million tokens: ` +
    `input, cache write, cache read, output. ` +
    `The EM adds them dated ${m.first_date} (the first turn of the model) with ` +
    `devd prices update --file <path> and then closes this need.`
  );
}
