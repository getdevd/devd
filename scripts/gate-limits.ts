/**
 * Prints the test gate limits for a host with the given number of cores, from the repo
 * config's `verify.gate`: `UNIT_BUDGET_S=<n>` and more lines (`TOTAL_BUDGET_S` and `CEILING_S` only when set), for scripts/test-run.sh.
 * No config file, or no `verify.gate`: prints nothing, exit 0. A config error or no class
 * that fits: a message on stderr, exit 2. The gate runs this in the repo root.
 */
import { existsSync, realpathSync } from "node:fs";
import { systemClock } from "../src/core/clock.ts";
import { describeConfigError, loadRepoConfig, repoConfigPath } from "../src/core/config.ts";
import { MemoryLogger } from "../src/core/log.ts";
import { run } from "../src/core/run.ts";

export type GateLimits = { readonly code: 0 | 2; readonly out: string; readonly err: string };

const fail = (err: string): GateLimits => ({ code: 2, out: "", err: `gate-limits: ${err}\n` });

/** The limits of the class that fits `cores`: the smallest `max_cores` >= cores, else the catch-all. */
export function gateLimits(cores: number, root: string, commonDir: string): GateLimits {
  if (!Number.isInteger(cores) || cores < 1)
    return fail(`the core count "${cores}" is not a positive integer`);
  const path = repoConfigPath(root, commonDir);
  if (!existsSync(path)) return { code: 0, out: "", err: "" };
  const loaded = loadRepoConfig(path);
  if (!loaded.ok)
    return fail(describeConfigError(loaded.error).replace(/\.(\d+)(?=[.:])/g, "[$1]"));
  const classes = loaded.value.verify?.gate;
  if (classes === undefined) return { code: 0, out: "", err: "" };
  const fits = classes
    .filter((c) => c.max_cores !== undefined && c.max_cores >= cores)
    .sort((a, b) => (a.max_cores ?? 0) - (b.max_cores ?? 0))[0];
  const picked = fits ?? classes.find((c) => c.max_cores === undefined);
  if (picked === undefined)
    return fail(`${path}: verify.gate has no class for ${cores} cores and none without max_cores`);
  const lines = [
    `UNIT_BUDGET_S=${picked.unit_s}`,
    `INTEGRATION_BUDGET_S=${picked.integration_s}`,
    ...(picked.total_s === undefined ? [] : [`TOTAL_BUDGET_S=${picked.total_s}`]),
    ...(picked.ceiling_s === undefined ? [] : [`CEILING_S=${picked.ceiling_s}`]),
  ];
  return { code: 0, out: `${lines.join("\n")}\n`, err: "" };
}

if (import.meta.main) {
  const root = realpathSync(process.cwd());
  const git = await run(
    {
      cmd: "git",
      args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      purpose: "gate-limits: find the repo's common git directory",
      timeoutMs: 20_000,
      cwd: root,
    },
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  const common = git.ok && git.value.exitCode === 0 ? git.value.stdout.trim() : "";
  const res = gateLimits(Number(process.argv[2]), root, common);
  process.stdout.write(res.out);
  process.stderr.write(res.err);
  process.exit(res.code);
}
