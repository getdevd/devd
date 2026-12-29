import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import {
  activeHolds,
  appendHold,
  DEFAULT_PROBE_MINUTES,
  HELD_TOOLS,
  type HeldTool,
  type Hold,
  isHeldTool,
  releaseHold,
  untilText,
} from "../core/provider-hold.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd limit
       devd limit set <claude|codex> [--until <ISO time>]
       devd limit clear <claude|codex>

Prints each provider that is held after a usage limit, with its reset time, or with
"reset unknown, next probe <time>". "set" stores a hold with source manual, for a limit seen in
another window; with no --until its reset is unknown and the tick probes it. "clear" ends a hold.
`;

const Flags = z.strictObject({ until: z.string().min(1).optional() });
const OPTIONS: ParseArgsOptionsConfig = { until: { type: "string" } };

/** One line of the listing. */
function lineOf(h: Hold): string {
  return `${h.tool} held ${untilText(h)} (${h.source})${h.text === "" ? "" : `: ${h.text}`}\n`;
}

type Request = {
  readonly verb: "set" | "clear" | undefined;
  readonly tool: HeldTool | undefined;
  readonly until: number | null;
};

/** The request of the arguments, or the text that refuses them. */
function requestOf(args: readonly string[], now: number): Request | string {
  const parsed = parseCommand(
    args,
    OPTIONS,
    Flags,
    z.union([z.tuple([]), z.tuple([z.enum(["set", "clear"]), z.string()])]),
  );
  if (!parsed.ok) return parsed.error;
  const [verb, tool] = parsed.value.positionals;
  const { until } = parsed.value.flags;
  if (tool !== undefined && !isHeldTool(tool)) return `the tool is one of ${HELD_TOOLS.join(", ")}`;
  if (until !== undefined && verb !== "set") return '--until goes with "set"';
  const at = until === undefined ? null : Date.parse(until);
  if (at !== null && (!Number.isFinite(at) || at <= now))
    return "--until is an ISO time in the future";
  return { verb, tool, until: at };
}

/** `devd limit`: the held providers, and a manual hold or release. */
export function limitCommand(args: readonly string[], deps: CliDeps): number {
  const now = deps.clock.now();
  const request = requestOf(args, now);
  if (typeof request === "string") {
    deps.err(`devd limit: ${request}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  if (config.value.hq !== undefined) {
    deps.err("devd limit: an install with workers keeps no hold\n");
    return EXIT_FAIL;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd limit: ${describeStoreError(store.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    const { verb, tool, until } = request;
    if (tool !== undefined && verb === "set") {
      const probe = config.value.tick?.limit_probe_minutes ?? DEFAULT_PROBE_MINUTES;
      appendHold(store.value, {
        tool,
        until,
        probe_at: until === null ? now + probe * 60_000 : null,
        source: "manual",
        text: "",
      });
    } else if (tool !== undefined && verb === "clear") {
      releaseHold(store.value, tool, "manual");
    }
    const held = activeHolds(store.value, now);
    deps.out(held.length === 0 ? "no held provider\n" : held.map(lineOf).join(""));
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
