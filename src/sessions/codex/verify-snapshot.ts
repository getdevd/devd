import {
  closeSync,
  constants,
  cpSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { type RunDeps, run } from "../../core/run.ts";
import type { GitRunner } from "../../vcs/git.ts";

type SnapshotRequest = {
  readonly source: string;
  readonly scratch: string;
  readonly head: string;
  readonly defaultBranch: string;
  readonly base?: string;
  readonly config: string;
};

/** A split full run needs the private record from the worker's trusted test command. */
export function requireSystemdPass(
  home: string,
  commit: string,
  test: readonly string[] | undefined,
  full: boolean,
): boolean {
  if (!full || test?.includes("--without-systemd") !== true) return false;
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("invalid submitted commit");
  const path = join(home, "verify-systemd", `${commit}.json`);
  const receipt = z.strictObject({ commit: z.literal(commit), status: z.literal("passed") });
  try {
    receipt.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error(`the trusted service-manager checks have no passing result for ${commit}`);
  }
  return true;
}

export async function prepareCodexVerifySnapshot(
  git: GitRunner,
  request: SnapshotRequest,
): Promise<string> {
  const checkout = join(request.scratch, "checkout");
  mkdirSync(checkout, { mode: 0o700 });
  const command = async (cwd: string, args: string[]): Promise<string> => {
    const result = await git({ cwd, args, timeoutMs: 60_000 });
    if (!result.ok) throw new Error(result.error);
    if (result.value.exitCode !== 0)
      throw new Error(result.value.stderr.trim() || "could not prepare the verifier checkout");
    return result.value.stdout.trim();
  };
  const defaultRef = `refs/remotes/origin/${request.defaultBranch}`;
  const defaultCommit = await command(request.source, [
    "rev-parse",
    "--verify",
    `${request.base ?? defaultRef}^{commit}`,
  ]).catch(async (cause: unknown) => {
    if (request.base !== undefined) throw cause;
    return command(request.source, [
      "rev-parse",
      "--verify",
      `refs/heads/${request.defaultBranch}^{commit}`,
    ]);
  });
  await command(checkout, ["init", "--quiet", "--template="]);
  await command(checkout, [
    "-c",
    "protocol.file.allow=always",
    "fetch",
    "--quiet",
    "--tags",
    "--",
    request.source,
    `${request.head}:refs/devd/submitted`,
    `${defaultCommit}:${defaultRef}`,
  ]);
  await command(checkout, [
    "-c",
    "core.hooksPath=/dev/null",
    "switch",
    "--quiet",
    "--detach",
    "refs/devd/submitted",
  ]);
  if ((await command(checkout, ["rev-parse", "HEAD"])) !== request.head)
    throw new Error("verifier checkout does not match the submitted commit");
  const configDir = join(checkout, ".devd");
  const dir = lstatSync(configDir, { throwIfNoEntry: false });
  if (dir === undefined) mkdirSync(configDir, { mode: 0o700 });
  else if (!dir.isDirectory()) throw new Error("invalid verifier checkout configuration directory");
  // Never follow a tracked symlink or overwrite a tracked configuration file.
  writeFileSync(join(configDir, "config.json"), request.config, { flag: "wx", mode: 0o600 });
  return checkout;
}

/** Run only the fixed Bun advisory query, without repository scripts, configuration or credentials. */
export async function auditCodexVerifyDependencies(
  git: GitRunner,
  checkout: string,
  scratch: string,
  commit: string,
  bun: string,
  ignore: readonly string[],
  deps: RunDeps,
): Promise<string> {
  const cwd = join(scratch, "audit");
  mkdirSync(cwd, { mode: 0o700 });
  for (const file of ["bun.lock", "package.json"]) {
    const blob = `${commit}:${file}`;
    const size = await git({ cwd: checkout, args: ["cat-file", "-s", blob], timeoutMs: 5_000 });
    const result = await git({ cwd: checkout, args: ["cat-file", "blob", blob], timeoutMs: 5_000 });
    if (
      !size.ok ||
      size.value.exitCode !== 0 ||
      !result.ok ||
      result.value.exitCode !== 0 ||
      Buffer.byteLength(result.value.stdout) !== Number(size.value.stdout.trim())
    )
      throw new Error(`cannot read the complete submitted ${file} for dependency audit`);
    writeFileSync(join(cwd, file), result.value.stdout, { flag: "wx", mode: 0o600 });
  }
  const audit = await run(
    {
      cmd: bun,
      args: ["audit", "--audit-level=high", ...ignore.map((id) => `--ignore=${id}`)],
      cwd,
      env: { HOME: cwd, PATH: "/usr/bin:/bin" },
      purpose: "audit the submitted Bun dependency lockfile",
      timeoutMs: 120_000,
    },
    deps,
  );
  if (!audit.ok) throw new Error("could not start the submitted dependency audit");
  if (audit.value.exitCode !== 0 || audit.value.truncated)
    throw new Error(
      `submitted dependency audit failed: ${audit.value.stderr || audit.value.stdout}`,
    );
  return audit.value.stdout;
}

/** Match operator rules against committed blobs. Never pass the rules or hits to repository code. */
export async function scanCodexVerifyOwnerRules(
  git: GitRunner,
  checkout: string,
  commit: string,
  rulesPath: string,
  required = false,
): Promise<boolean> {
  const source =
    lstatSync(rulesPath, { throwIfNoEntry: false }) === undefined
      ? ""
      : readFileSync(rulesPath, "utf8");
  const rules = source
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  if (rules.length === 0) {
    if (required)
      throw new Error("split verification requires nonempty worker owner-identifier rules");
    return false;
  }
  const result = await git({
    cwd: checkout,
    args: [
      "grep",
      "--quiet",
      "-I",
      "--no-textconv",
      "-E",
      "-f",
      "-",
      commit,
      "--",
      ".",
      ":(exclude,top)scripts/owner-scan.rules.example",
    ],
    stdin: `${rules.join("\n")}\n`,
    timeoutMs: 30_000,
  });
  if (result.ok && result.value.exitCode === 1) return true;
  if (result.ok && result.value.exitCode === 0)
    throw new Error("submitted revision matches an operator owner-identifier rule");
  throw new Error("could not complete the submitted owner-identifier scan");
}

/** Stage the operator-provisioned project cache without exposing its source to repo code. */
export function stageCodexVerifyBunCache(source: string, scratch: string): void {
  if (!isAbsolute(source) || !lstatSync(source).isDirectory())
    throw new Error("Codex verifier Bun cache must be an absolute path to a directory");
  const destination = join(scratch, ".bun", "install", "cache");
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
}

/** Pin the Engineer-supplied check file before reading it on the trusted worker. */
export function readCodexVerifyCheck(root: string, check: string): Buffer {
  const fd = openSync(
    resolve(root, check),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const local = relative(root, realpathSync(`/proc/self/fd/${fd}`));
    const stat = fstatSync(fd);
    if (local === ".." || local.startsWith("../") || isAbsolute(local) || !stat.isFile())
      throw new Error("check file is outside the assigned checkout or is not a regular file");
    const limit = 64 * 1024;
    if (stat.size > limit) throw new Error("verification check file exceeds 64 KiB");
    const bytes = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const next = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (next === 0) break;
      offset += next;
    }
    if (offset > limit) throw new Error("verification check file exceeds 64 KiB");
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}
