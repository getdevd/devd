import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { blamesOf, failingCommandOf } from "../core/card-cause.ts";
import {
  type Config,
  describeConfigError,
  devdHome,
  loadConfig,
  loadRepoConfig,
  type RepoConfig,
  repoConfigPath,
} from "../core/config.ts";
import { CardRef } from "../core/ids.ts";
import { MemoryLogger } from "../core/log.ts";
import { err, ok, type Result } from "../core/result.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { secretsOfSession, storedOutput } from "../core/verifier-secrets.ts";
import { execOf, newestOfBranch, runOnBase } from "../tick/base-red.ts";
import { projectOfCardSession } from "../tick/blocker.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { sessionProject } from "./session-project.ts";

const USAGE = `usage: devd card reproduce --card <id>

  reproduce  run the \`Failing command:\` of the card's current text in a clean detached
             checkout of the newest commit of origin's default branch, and store each run
             (command, exit code, output, base commit). With \`Blames: gate\` or
             \`Blames: environment\` it runs up to 3 times and stops at the first exit 0.
             Spec review reads these runs; copy your \`Quote:\` lines from the printed output.
`;

const FLAG_SPEC: ParseArgsOptionsConfig = { card: { type: "string" } };
const Flags = z.strictObject({ card: CardRef });

/** The repo root and config of the card's project, or why they are unknown. */
function repoOf(
  config: Config,
  store: Store,
  card: string,
  home: string,
  deps: CliDeps,
): Result<{ root: string; repo: RepoConfig }, string> {
  const chosen = sessionProject(config, home, deps);
  const names = Object.keys(config.projects ?? {});
  const project =
    chosen.project ??
    projectOfCardSession(store, card) ??
    (names.length === 1 ? names[0] : undefined);
  const root = project === undefined ? undefined : config.projects?.[project]?.repo;
  if (root === undefined) return err(chosen.error ?? "no project with a repo for this card");
  const repo = loadRepoConfig(repoConfigPath(root, join(root, ".git")));
  return repo.ok ? ok({ root, repo: repo.value }) : err(`cannot read the repo config of ${root}`);
}

/** Why the command may not run: a `bun test` command where the repo test command is another one. */
function commandRefusal(command: string, test: RepoConfig["test"]): string | null {
  const bunTest = /^bun\s+test(\s|$)/.test(command);
  if (!bunTest || test === undefined || (test[0] === "bun" && test[1] === "test")) return null;
  return `the command starts a test with \`bun test\`, but the repo test command is \`${test.join(" ")}\`; run the command the gate runs`;
}

/** The card's failing command and its stored text, or why there is none. */
function failingOf(store: Store, card: string): Result<{ text: string; command: string }, string> {
  const text = store.latestCardText(card)?.description;
  if (text === undefined) return err(`no saved text for ${card}`);
  const command = failingCommandOf(text);
  return command === null
    ? err("the card text has no line `Failing command:` with one backticked command")
    : ok({ text, command });
}

/** Runs and stores the command up to `most` times; the exit code of the command. */
async function runAndStore(
  store: Store,
  deps: CliDeps,
  site: { root: string; repo: RepoConfig; timeoutMs: number },
  card: CardRef,
  failing: { text: string; command: string },
): Promise<number> {
  const exec = execOf(deps.env, deps.clock, new MemoryLogger(deps.clock), deps.exec);
  const base = await newestOfBranch(exec, site.root, site.repo.default_branch);
  if (base === null) {
    deps.err(`devd card reproduce: could not read origin/${site.repo.default_branch}\n`);
    return EXIT_FAIL;
  }
  const secrets = secretsOfSession(deps.env);
  const rev = store.cardState(card)?.text_rev ?? 0;
  const blames = blamesOf(failing.text);
  for (let i = 1; i <= (blames === "code" ? 1 : 3); i++) {
    const ran = await runOnBase(
      { root: site.root, exec, scratchEnv: deps.env, timeoutMs: site.timeoutMs },
      base,
      failing.command,
    );
    if (ran === null || ran.exitCode === null || ran.timedOut) {
      deps.err("devd card reproduce: the run did not finish; nothing stored for it\n");
      return EXIT_FAIL;
    }
    const output = storedOutput(ran.output, secrets);
    store.recordCauseRun({
      card,
      rev,
      base,
      command: failing.command,
      exit_code: ran.exitCode,
      output,
    });
    deps.out(`run ${i}: exit code ${ran.exitCode} at ${base.slice(0, 12)}\n${output}\n`);
    if (ran.exitCode === 0) break;
  }
  return EXIT_OK;
}

/** `devd card reproduce`. */
export async function reproduceCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, FLAG_SPEC, Flags, z.tuple([]));
  if (!parsed.ok) {
    deps.err(`devd card reproduce: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { card } = parsed.value.flags;
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const opened = Store.openIn(home, config.value, deps.clock);
  if (!opened.ok) {
    deps.err(`devd card reproduce: ${describeStoreError(opened.error)}\n`);
    return EXIT_USAGE;
  }
  const store = opened.value;
  try {
    const failing = failingOf(store, card);
    const site = failing.ok ? repoOf(config.value, store, card, home, deps) : failing;
    if (!failing.ok || !site.ok) {
      deps.err(
        `devd card reproduce: ${failing.ok ? (site.ok ? "" : site.error) : failing.error}\n`,
      );
      return EXIT_USAGE;
    }
    const refused = commandRefusal(failing.value.command, site.value.repo.test);
    if (refused !== null) {
      deps.err(`devd card reproduce: not run: ${refused}\n`);
      return EXIT_USAGE;
    }
    const timeoutMs = (config.value.tick?.base_red_timeout_seconds ?? 600) * 1000;
    return await runAndStore(store, deps, { ...site.value, timeoutMs }, card, failing.value);
  } finally {
    store.close();
  }
}
