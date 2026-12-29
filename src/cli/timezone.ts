import { join } from "node:path";
import { z } from "zod";
import { devdHome, emTimezone, loadConfig } from "../core/config.ts";
import {
  isUtcName,
  isValidZone,
  lookupProposal,
  NO_LOOKUP_TEXT,
  NO_PROPOSAL_TEXT,
  systemProposal,
} from "../setup/timezone.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd timezone propose [--lookup]

Proposes the owner's time zone and never writes it. Write it with devd config set em.timezone
only after the owner says yes. --lookup sends this machine's IP address to ipapi.co.
`;

const Flags = z.strictObject({ lookup: z.boolean().optional() });
const Positionals = z.tuple([z.literal("propose")]);

/** `devd timezone propose [--lookup]`. */
export async function timezoneCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, { lookup: { type: "boolean" } }, Flags, Positionals);
  if (!parsed.ok) {
    deps.err(`devd timezone: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  if (config.ok && config.value.em?.timezone !== undefined) {
    deps.out(`set: ${emTimezone(config.value)}\n`);
    return EXIT_OK;
  }
  const system = (
    deps.systemTimeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  )();
  if (!isUtcName(system)) {
    deps.out(systemProposal(system));
    return EXIT_OK;
  }
  if (parsed.value.flags.lookup !== true) {
    deps.out(NO_LOOKUP_TEXT);
    return EXIT_OK;
  }
  const found = deps.timezoneLookup === undefined ? null : await deps.timezoneLookup();
  if (found?.ok && isValidZone(found.value.timezone) && found.value.city !== "") {
    deps.out(lookupProposal(found.value.timezone, found.value.city));
    return EXIT_OK;
  }
  deps.out(NO_PROPOSAL_TEXT);
  return EXIT_FAIL;
}
