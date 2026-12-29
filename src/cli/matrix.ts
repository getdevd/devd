import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { z } from "zod";
import { type Config, describeConfigError, devdHome, loadConfig } from "../core/config.ts";
import { devdTemp, pidOwner } from "../core/devd-temp.ts";
import { JsonlFileLogger } from "../core/log.ts";
import { run } from "../core/run.ts";
import { describeStoreError, Store } from "../core/store.ts";
import { parseCommand } from "./args.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";
import { sessionProject } from "./session-project.ts";

const USAGE = `usage: devd matrix run <version> --attempt <id> [--project <name>]

Clones the tag v<version> of the project's repo into a new temp directory, runs
\`bun install\` and \`bun run test:live:tl-matrix\` there, and stores one matrix.run event
{version, attempt, passed, failed, exit, output}. output is the path of the saved full output.
The project is --project, else DEVD_PROJECT, else the repo of the current directory.
Exits 0 when the matrix passed, 1 when it did not.
`;

/** Far above the 1 MB default, so the saved file holds the whole matrix output. */
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const CLONE_TIMEOUT_MS = 5 * 60_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** The matrix takes about 6 minutes; this leaves room for a slow host. */
const MATRIX_TIMEOUT_MS = 30 * 60_000;

const Version = z
  .string()
  .regex(/^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/, "a version like 0.8.24");
const Attempt = z.string().regex(/^[A-Za-z0-9._-]+$/, "letters, digits, . _ -");

const OPTIONS: ParseArgsOptionsConfig = {
  attempt: { type: "string" },
  project: { type: "string" },
};
const Flags = z.strictObject({ attempt: Attempt, project: z.string().min(1).optional() });
const Positionals = z.tuple([z.literal("run"), Version]);

const countOf = (output: string, word: "pass" | "fail"): number => {
  const m = new RegExp(`^\\s*(\\d+) ${word}\\s*$`, "m").exec(output);
  return m?.[1] === undefined ? 0 : Number(m[1]);
};

function matrixSource(
  config: Config,
  name: string | undefined,
  cwd: string,
): string | { error: string } {
  if (name === undefined || name === "") return cwd;
  const project = config.projects?.[name];
  return project === undefined ? { error: `unknown project "${name}"` } : project.repo;
}

export async function matrixCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseCommand(args, OPTIONS, Flags, Positionals);
  if (!parsed.ok) {
    deps.err(`devd matrix: ${parsed.error}\n${USAGE}`);
    return EXIT_USAGE;
  }
  const { attempt } = parsed.value.flags;
  const version = parsed.value.positionals[1];
  const home = devdHome(deps.env);
  const config = loadConfig(join(home, "config.json"));
  if (!config.ok) {
    deps.err(`${describeConfigError(config.error)}\n`);
    return EXIT_USAGE;
  }
  const resolvedProject = sessionProject(config.value, home, deps, parsed.value.flags.project);
  if (resolvedProject.error !== undefined) {
    deps.err(`devd matrix: ${resolvedProject.error}\n`);
    return EXIT_USAGE;
  }
  const source = matrixSource(
    config.value,
    resolvedProject.project ?? deps.env.DEVD_PROJECT,
    deps.cwd,
  );
  if (typeof source !== "string") {
    deps.err(`devd matrix: ${source.error}\n`);
    return EXIT_USAGE;
  }

  const logger = new JsonlFileLogger(join(home, "devd.log"), deps.clock);
  const exec = deps.exec ?? run;
  // The clone goes in a child folder: the marker file of devdTemp sits in the parent.
  const root = devdTemp("matrix", pidOwner());
  const dir = join(root, "repo");
  let output = "";
  const step = async (
    cmd: string,
    cmdArgs: string[],
    timeoutMs: number,
    cwd?: string,
  ): Promise<number> => {
    const res = await exec(
      {
        cmd,
        args: cmdArgs,
        purpose: `matrix: ${cmd} ${cmdArgs[0] ?? ""}`,
        timeoutMs,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        ...(cwd === undefined ? {} : { cwd }),
      },
      { clock: deps.clock, logger },
    ).catch((e: unknown) => String(e));
    if (typeof res === "string") {
      output += `$ ${cmd} ${cmdArgs.join(" ")}\n${res}\n`;
      return EXIT_FAIL;
    }
    if (!res.ok) {
      output += `$ ${cmd} ${cmdArgs.join(" ")}\n${JSON.stringify(res.error)}\n`;
      return EXIT_FAIL;
    }
    const { stdout, stderr, exitCode, timedOut, truncated } = res.value;
    output += `$ ${cmd} ${cmdArgs.join(" ")}\n${stdout}${stderr}${truncated ? "\n(output truncated)\n" : ""}${timedOut ? "\n(timed out)\n" : ""}`;
    return exitCode ?? (timedOut ? 124 : EXIT_FAIL);
  };

  let exit = await step(
    "git",
    ["clone", "--branch", `v${version}`, "--depth", "1", source, dir],
    CLONE_TIMEOUT_MS,
  );
  let matrixOutput = "";
  if (exit === 0) exit = await step("bun", ["install"], INSTALL_TIMEOUT_MS, dir);
  if (exit === 0) {
    const before = output.length;
    exit = await step("bun", ["run", "test:live:tl-matrix"], MATRIX_TIMEOUT_MS, dir);
    matrixOutput = output.slice(before);
  }
  rmSync(root, { recursive: true, force: true });
  const passed = countOf(matrixOutput, "pass");
  const failed = countOf(matrixOutput, "fail");

  const saved = join(home, "matrix", `${version}-${attempt}.log`);
  mkdirSync(join(home, "matrix"), { recursive: true });
  writeFileSync(saved, output);
  const store = Store.openIn(home, config.value, deps.clock);
  if (!store.ok) {
    deps.err(`devd matrix: ${describeStoreError(store.error)}\n`);
    return EXIT_FAIL;
  }
  try {
    store.value.appendEvent("matrix.run", {
      version,
      attempt,
      passed,
      failed,
      exit,
      output: saved,
    });
  } finally {
    store.value.close();
  }
  deps.out(`matrix ${version} attempt ${attempt}: ${passed} pass, ${failed} fail, exit ${exit}\n`);
  return exit === 0 ? EXIT_OK : EXIT_FAIL;
}
