import { resolve } from "node:path";
import { z } from "zod";
import {
  type Config,
  describeConfigError,
  devdHome,
  kitOf,
  loadConfig,
  repoConfigPath,
} from "../core/config.ts";
import { ensureKit } from "../core/kit.ts";
import { MemoryLogger } from "../core/log.ts";
import { configuredProjectFailures, projectFailuresWithSetup } from "../sessions/preflight.ts";
import { writeTargetedDefaults } from "../sessions/setup.ts";
import { parseFlags } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { kitLines, kitMachines } from "./kit.ts";

const USAGE = `usage: devd setup [--repo <dir>] [--project <name>]

Writes verify.targeted_cmd and verify.test_globs to the repo config when the repo's
package.json test script runs bun test and the config sets neither key. A value that
is already there is never changed.
With --project, check that project's worker configuration and recheck the repo after setup.
`;

const Flags = z.strictObject({
  repo: z.string().min(1).optional(),
  project: z.string().min(1).optional(),
});

/** Makes the project's kit file when it has none, and prints the kit's check lines. */
async function setupKit(config: Config, project: string, deps: CliDeps): Promise<void> {
  const kit = kitOf(config, project);
  if (kit === null) return;
  ensureKit(deps.env, kit);
  const checked = await kitLines(kit, deps, config, kitMachines(config));
  for (const l of checked.lines) deps.out(`${l}\n`);
}

/** `devd setup`: prepares the repo config for `devd verify`. */
export async function setupCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const flags = parseFlags(args, { repo: { type: "string" }, project: { type: "string" } }, Flags);
  if (!flags.ok) {
    deps.err(`devd setup: ${flags.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (flags.value.project !== undefined) {
    const config = loadConfig(resolve(devdHome(deps.env), "config.json"));
    if (!config.ok) {
      deps.err(`devd setup: ${describeConfigError(config.error)}\n`);
      return EXIT_FAIL;
    }
    const name = flags.value.project;
    await setupKit(config.value, name, deps);
    const failures = configuredProjectFailures(config.value, name);
    if (failures.length === 0) {
      const repo = resolve(
        deps.cwd,
        flags.value.repo ?? config.value.projects?.[name]?.repo ?? ".",
      );
      failures.push(
        ...(await projectFailuresWithSetup(repo, {
          clock: deps.clock,
          logger: new MemoryLogger(deps.clock),
          env: deps.env,
        })),
      );
    }
    if (failures.length > 0) {
      for (const f of failures) deps.err(`${f.check}: ${f.detail}\n  fix: ${f.fix}\n`);
      return EXIT_FAIL;
    }
    deps.out(`setup: project ${name} is ready\n`);
    return EXIT_OK;
  }
  const root = resolve(deps.cwd, flags.value.repo ?? ".");
  const path = repoConfigPath(root, resolve(root, ".git"));
  const changed = writeTargetedDefaults(path, root);
  deps.out(changed ? `setup: wrote verify keys to ${path}\n` : "setup: nothing to change\n");
  return EXIT_OK;
}
