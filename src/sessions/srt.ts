import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { err } from "../core/result.ts";
import { run } from "../core/run.ts";
import { type RunSandboxInputs, runSandboxPolicy } from "./sandbox-policy.ts";

/**
 * Writes the `srt` settings file of one run and returns the command prefix that uses it.
 * `strictAllowlist` fails a host outside the list with no prompt.
 */
function settingsPrefix(
  policy: { readonly allowWrite: readonly string[]; readonly allowedDomains: readonly string[] },
  file: string,
  srt: string,
): readonly [string, string, string] {
  writeFileSync(
    file,
    JSON.stringify({
      filesystem: { allowWrite: policy.allowWrite, denyRead: [], denyWrite: [] },
      network: {
        strictAllowlist: true,
        allowedDomains: policy.allowedDomains,
        deniedDomains: [],
      },
    }),
    // `wx`: an existing file or link fails the write, so nothing a command made is followed.
    { mode: 0o600, flag: "wx" },
  );
  return [srt, "--settings", file];
}

/** The command prefix of one run, with the policy that `runSandboxPolicy` gives for `inputs`. */
export function srtPrefix(
  inputs: RunSandboxInputs,
  file: string,
  srt = "srt",
): readonly [string, string, string] {
  return settingsPrefix(runSandboxPolicy(inputs), file, srt);
}

/**
 * A `run` that runs each command through `srt`, with writes limited to its working folder,
 * `tmp`, the caches and the extra paths. `srt` sets `TMPDIR` itself, so `tmp` goes in as
 * `CLAUDE_CODE_TMPDIR`. A request with no working folder is refused.
 */
export function srtRun(opts: {
  readonly srt: string;
  readonly tmp: string;
  /** Where the settings files go: a folder the sandbox cannot write. */
  readonly settingsDir: string;
  readonly extraWritable?: readonly string[] | undefined;
  readonly allowedHosts?: readonly string[] | undefined;
  readonly home?: string | undefined;
  readonly exec?: typeof run;
}): typeof run {
  const exec = opts.exec ?? run;
  let count = 0;
  return (req, deps) => {
    if (req.cwd === undefined)
      return Promise.resolve(
        err({ kind: "invalid-request", detail: "a sandboxed command has no working folder" }),
      );
    mkdirSync(opts.tmp, { recursive: true });
    mkdirSync(opts.settingsDir, { recursive: true });
    count += 1;
    const [srt, flag, file] = srtPrefix(
      {
        checkout: req.cwd,
        tmp: opts.tmp,
        extraWritable: opts.extraWritable,
        allowedHosts: opts.allowedHosts,
        home: opts.home,
      },
      join(opts.settingsDir, `srt-${count}.json`),
      opts.srt,
    );
    return exec(
      {
        ...req,
        cmd: srt,
        args: [flag, file, "--", req.cmd, ...(req.args ?? [])],
        env: { ...(req.env ?? {}), CLAUDE_CODE_TMPDIR: opts.tmp },
      },
      deps,
    );
  };
}

/**
 * A `run` that runs each command through `srt` with writes to `writable` only and no network.
 * It is for git commands on a folder that the sandboxed session can write: a config there may
 * name a program, which then runs inside the sandbox and not beside the trusted side.
 */
export function srtConfinedRun(opts: {
  readonly srt: string;
  readonly writable: readonly string[];
  /** Where the settings files go: a folder the sandbox cannot write. */
  readonly settingsDir: string;
  readonly exec?: typeof run;
}): typeof run {
  const exec = opts.exec ?? run;
  return (req, deps) => {
    mkdirSync(opts.settingsDir, { recursive: true });
    const [srt, flag, file] = settingsPrefix(
      { allowWrite: opts.writable, allowedDomains: [] },
      join(opts.settingsDir, `srt-confined-${crypto.randomUUID()}.json`),
      opts.srt,
    );
    return exec({ ...req, cmd: srt, args: [flag, file, "--", req.cmd, ...(req.args ?? [])] }, deps);
  };
}
