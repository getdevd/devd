import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { collectPage, pageSince, renderPage, writePageFile } from "../tick/digest-page.ts";
import { buildOwnerDigest } from "../tick/em-digest.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { viaHq } from "./messages.ts";

const USAGE = `usage: devd digest [--json] [--page <file>]

Prints the owner digest, built from the store and the tracker cache: a verdict line with a
tag and exact counts, then Moved, Stuck, You and Spend today, in at most 5 lines. Send it to the owner unchanged. It writes nothing: it does
not close a need, record a digest or send a message. --json prints the same facts as JSON, with
"changed" set when the lines differ from those of the last digest sent. --page writes the HTML page
of the day to a file; --week makes it the weekly form on any day. Neither writes to the store.
`;

const Flags = z.strictObject({
  json: z.boolean().optional(),
  page: z.string().min(1).optional(),
  week: z.boolean().optional(),
});

function digestLocal(args: readonly string[], deps: CliDeps): number {
  const flags = parseFlags(
    args,
    { json: { type: "boolean" }, page: { type: "string" }, week: { type: "boolean" } },
    Flags,
  );
  if (!flags.ok) {
    deps.err(`devd digest: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd digest: ${describeStoreError(opened.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    if (flags.value.week === true && flags.value.page === undefined) {
      deps.err(`devd digest: --week needs --page <file>\n${USAGE}`);
      return EXIT_USAGE;
    }
    if (flags.value.page !== undefined) {
      const now = deps.clock.now();
      const page = collectPage(
        opened.value,
        config.value,
        deps.env,
        now,
        pageSince(opened.value, config.value, now),
        flags.value.week === true,
      );
      writePageFile(flags.value.page, renderPage(page));
      deps.out(`${flags.value.page}\n`);
      return EXIT_OK;
    }
    const d = buildOwnerDigest(opened.value, config.value, deps.env, deps.clock.now(), {
      write: false,
    });
    if (flags.value.json === true) {
      const { since, changed, verdict, moved, stuck, you, spend } = d;
      const usage = {
        tokens_per_landed_card_24h: d.usage.per_card.per_card,
        landed_cards_24h: d.usage.per_card.cards,
        week_tokens: d.usage.week_tokens,
        week_share_percent: d.usage.share_percent,
        warn_percent: d.usage.warn_percent,
      };
      deps.out(
        `${JSON.stringify({ since, changed, verdict, moved, stuck, you, spend, usage }, null, 2)}\n`,
      );
    } else deps.out(`${d.text}\n`);
    return EXIT_OK;
  } finally {
    opened.value.close();
  }
}

/** `devd digest [--json]`: the owner digest, built in code from live state. Writes nothing. */
export const digestCommand = viaHq("digest", digestLocal);
