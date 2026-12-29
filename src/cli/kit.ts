import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type Config,
  devdHome,
  HQ_MACHINE,
  kitOf,
  loadConfig,
  preflightAllPaths,
} from "../core/config.ts";
import {
  findResource,
  importKit,
  type Kit,
  type KitResource,
  kitPath,
  loadKit,
} from "../core/kit.ts";
import { MemoryLogger } from "../core/log.ts";
import { runCheck } from "../core/owner-need-check.ts";
import { machineTransport } from "../remote/transport.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd kit import <kit> <file>
       devd kit check <kit> [--machine <alias>]

  import  adds or replaces the entries of <file> by name; the other entries stay. The file is
          { "environment": "<text>", "resources": [ { "name", "aliases", "check", "use", "cap" } ] }.
  check   runs each check of the kit and prints one line for each resource.
`;

/** True when the check exits 0 on the machine: HQ here, a worker through the transport. */
async function reaches(
  check: string,
  machine: string,
  deps: CliDeps,
  config: Config,
): Promise<boolean> {
  if (machine === HQ_MACHINE) return (await runCheck(check, deps.clock, deps.exec)).exit === 0;
  const home = devdHome(deps.env);
  const transport =
    deps.transport ??
    machineTransport({
      machines: () => config.machines ?? {},
      home,
      clock: deps.clock,
      logger: new MemoryLogger(deps.clock),
      exec: deps.exec,
    });
  const res = await transport.exec(machine, ["sh", "-c", check], { timeoutMs: 30_000 });
  return res.ok && res.value.exitCode === 0;
}

/** The lines of a kit's check on the machines, in the style of `devd doctor`; `fail` is true on a FAIL line. */
export async function kitLines(
  name: string,
  deps: CliDeps,
  config: Config,
  machines: readonly string[],
): Promise<{ readonly lines: string[]; readonly fail: boolean }> {
  const loaded = loadKit(deps.env, name);
  if (!loaded.ok) return { lines: [`FAIL kit ${name}: ${loaded.error}`], fail: true };
  const kit: Kit = loaded.value ?? { environment: name, resources: [] };
  const lines: string[] = [];
  for (const r of kit.resources) {
    if (r.check === "") {
      lines.push(`note kit ${name}: ${r.name} has no check`);
      continue;
    }
    for (const m of machines)
      if (!(await reaches(r.check, m, deps, config)))
        lines.push(`FAIL kit ${name}: ${r.name} not reachable on ${m}`);
  }
  const fail = lines.some((l) => l.startsWith("FAIL"));
  if (!fail) lines.push(`ok   kit ${name}: ${kit.resources.length} resources`);
  return { lines, fail };
}

/** The machines a kit is checked on: HQ and each machine of the config. */
export const kitMachines = (config: Config): string[] => [
  HQ_MACHINE,
  ...Object.keys(config.machines ?? {}).filter((m) => m !== HQ_MACHINE),
];

/** The kits that projects of the config name, once each. */
export const kitNames = (config: Config): string[] => [
  ...new Set(Object.keys(config.projects ?? {}).flatMap((p) => kitOf(config, p) ?? [])),
];

const usageError = (deps: CliDeps, why: string): number => {
  deps.err(`devd kit: ${why}\n${USAGE}`);
  return EXIT_USAGE;
};

/** `devd kit import <kit> <file>`. */
function importCommand(rest: readonly string[], deps: CliDeps): number {
  const parsed = parseCommand(
    rest,
    {},
    z.strictObject({}),
    z.tuple([z.string().min(1), z.string().min(1)]),
  );
  if (!parsed.ok) return usageError(deps, parsed.error);
  const [kit, file] = parsed.value.positionals;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return usageError(deps, `cannot read ${file}`);
  }
  const done = importKit(deps.env, kit, text);
  if (!done.ok) {
    deps.err(`devd kit: ${done.error}\n`);
    return EXIT_FAIL;
  }
  deps.out(`kit ${kit}: imported ${done.value} resources into ${kitPath(deps.env, kit)}\n`);
  return EXIT_OK;
}

/** `devd kit check <kit> [--machine <alias>]`. */
async function checkCommand(rest: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    rest,
    { machine: { type: "string" } },
    z.strictObject({ machine: z.string().min(1).optional() }),
    z.tuple([z.string().min(1)]),
  );
  if (!parsed.ok) return usageError(deps, parsed.error);
  const config = loadConfig(join(devdHome(deps.env), "config.json"));
  const cfg: Config = config.ok ? config.value : {};
  const [kit] = parsed.value.positionals;
  const on = [parsed.value.flags.machine ?? HQ_MACHINE];
  const result = await kitLines(kit, deps, cfg, on);
  for (const l of result.lines) deps.out(`${l}\n`);
  return result.fail ? EXIT_FAIL : EXIT_OK;
}

/** `devd kit import|check`. */
export async function kitCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "import") return importCommand(rest, deps);
  if (sub === "check") return checkCommand(rest, deps);
  return usageError(deps, "expected import or check");
}

/** The kit of a project whose setting is on; null for any other project. */
export const projectKit = (config: Config, project: string | null): string | null =>
  project !== null && preflightAllPaths(config, project) ? kitOf(config, project) : null;

/**
 * The kit entry of a resource of the project's kit, when its setting is on. An owner need for a
 * resource of the kit is checked against this entry. Only the caller's own project is read.
 */
export function kitEntryFor(
  config: Config,
  env: CliDeps["env"],
  project: string | null,
  resource: string,
): { readonly kit: string; readonly entry: KitResource } | null {
  const kit = projectKit(config, project);
  if (kit === null) return null;
  const loaded = loadKit(env, kit);
  const entry =
    loaded.ok && loaded.value !== null ? findResource(loaded.value, resource) : undefined;
  return entry === undefined ? null : { kit, entry };
}

/** The refusal text of an ask for a resource that the kit already gives: its `use` line. */
export const kitUseRefusal = (kit: string, entry: KitResource): string =>
  `already-met: the test kit ${kit} gives ${entry.name} and it is reachable here. Use it: ${entry.use === "" ? "see the kit entry" : entry.use}`;
