import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { JsonlFileLogger } from "../core/log.ts";
import type { Result } from "../core/result.ts";
import { describeRunError, type RunError, type RunOutput, run } from "../core/run.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { DEPLOY_DEFERRED_EXIT, DEPLOY_MS, deployOf } from "../tick/deploy-run.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd deploy-exec <project> <commit> <attempt> <clone> <output>

Internal. Runs the project's release.staging_command, read from its repo config, in <clone>,
with its stdout and stderr in <output>, and appends one deploy.result event when it ends.
Started by an HQ tick.
`;

const word = z.string().min(1);

/** The output text and the exit code of a finished (or failed) run of the command. */
function describeEnd(res: Result<RunOutput, RunError>): { text: string; exit: number } {
  if (!res.ok) return { text: `${describeRunError(res.error)}\n`, exit: -1 };
  const timeout = res.value.timedOut ? "the deploy command timed out\n" : "";
  return { text: res.value.stdout + res.value.stderr + timeout, exit: res.value.exitCode ?? -1 };
}

/** `devd deploy-exec`: the process a tick starts outside itself; it waits for the deploy. */
export async function deployExecCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(
    args,
    {},
    z.strictObject({}),
    z.tuple([word, word, z.coerce.number().int().min(1), word, word]),
  );
  if (!parsed.ok) {
    deps.err(`devd deploy-exec: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const [project, commit, attempt, clone, output] = parsed.value.positionals;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd deploy-exec: ${describeStoreError(store.error)}\n`);
    return EXIT_USAGE;
  }
  try {
    if (!store.value.eventExists("deploy.launch", { project, commit, attempt })) {
      deps.err(`devd deploy-exec: ${project} has no launch of ${commit}\n`);
      return EXIT_FAIL;
    }
    // The command comes from the repo config, never from the arguments of this process.
    const command = deployOf(config.value, project)?.command;
    if (command === undefined) {
      writeFileSync(output, `${project} has no staging command for the tick to run\n`);
      store.value.appendDeployResultOnce({ project, commit, attempt, exit: -1, output });
      return EXIT_OK;
    }
    const [cmd, ...rest] = command;
    const logger = new JsonlFileLogger(config.value.log_path ?? join(home, "devd.log"), deps.clock);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(deps.env)) if (v !== undefined) env[k] = v;
    const res = await (deps.exec ?? run)(
      {
        cmd: cmd ?? "",
        args: rest,
        purpose: `deploy: ${project}`,
        timeoutMs: DEPLOY_MS,
        cwd: clone,
        env,
      },
      { clock: deps.clock, logger },
    );
    const { text, exit } = describeEnd(res);
    // Exit 75 is a deferral (the release lock stayed held): the result says so, and the tick
    // runs the commit again without counting a failed attempt.
    const note =
      exit === DEPLOY_DEFERRED_EXIT ? "deferred: the deploy lock was busy; it runs again\n" : "";
    writeFileSync(output, note + text);
    store.value.appendDeployResultOnce({ project, commit, attempt, exit, output });
    return EXIT_OK;
  } finally {
    store.value.close();
  }
}
