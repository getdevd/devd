import { homedir } from "node:os";
import { join } from "node:path";
import { GITHUB_HOSTS } from "../vcs/github-hosts.ts";
import type { SessionTarget } from "./runner.ts";

/** The hosts an Engineer in the sandbox may reach unless the config adds more. */
const DEFAULT_ALLOWED_HOSTS: readonly string[] = [
  ...GITHUB_HOSTS,
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
];

/** The temp folder the Claude sandbox gives its commands. */
// devd-temp-allow: the Claude sandbox makes this folder itself; devd only allows writes to it
const SANDBOX_TEMP = "/tmp/claude";

/** What the sandbox of one Engineer session is built from. */
export type SandboxInputs = {
  /** The one checkout of the card. */
  readonly worktree: string;
  /** The project's `engineer_writable` paths. */
  readonly extraWritable?: readonly string[] | undefined;
  /** The private git folder of the session. */
  readonly gitFolder: string;
  /** The `sessions.engineer.allowed_hosts` entries; they add to the default hosts. */
  readonly allowedHosts?: readonly string[] | undefined;
  /** The user's home, for the cache folders. Default: the process home. */
  readonly home?: string | undefined;
};

/** The package cache folders a sandboxed run may write. */
function cacheFolders(home: string): string[] {
  return [
    join(home, ".bun", "install", "cache"),
    join(home, ".npm"),
    join(home, ".cache"),
    join(home, "Library", "Caches"),
  ];
}

/**
 * The paths a sandboxed Engineer may write: its worktree, the project's extra paths, the
 * private git folder, the shared temp folder of the sandbox and the package caches. With
 * the worktree alone, a test run cannot write its temp files or its package cache.
 */
function sandboxWritePaths(inputs: SandboxInputs): string[] {
  const home = inputs.home ?? homedir();
  return [
    ...new Set([
      inputs.worktree,
      ...(inputs.extraWritable ?? []),
      inputs.gitFolder,
      SANDBOX_TEMP,
      ...cacheFolders(home),
    ]),
  ];
}

/** What the sandbox of one repo command of a verify is built from. */
export type RunSandboxInputs = {
  /** The checkout the command runs in. */
  readonly checkout: string;
  /** The temp folder of the run; it takes the place of `/tmp/claude`. */
  readonly tmp: string;
  /** The project's `engineer_writable` paths. */
  readonly extraWritable?: readonly string[] | undefined;
  /** The `sessions.engineer.allowed_hosts` entries; they add to the default hosts. */
  readonly allowedHosts?: readonly string[] | undefined;
  /** The user's home, for the cache folders. Default: the process home. */
  readonly home?: string | undefined;
};

/**
 * The write roots and hosts of a run with no private git folder (the repo commands of
 * `devd verify`): the checkout, the temp folder of the run, the project's extra paths and
 * the package caches, and the same hosts as an Engineer session.
 */
export function runSandboxPolicy(inputs: RunSandboxInputs): {
  readonly allowWrite: string[];
  readonly allowedDomains: string[];
} {
  const home = inputs.home ?? homedir();
  return {
    allowWrite: [
      ...new Set([
        inputs.checkout,
        inputs.tmp,
        ...(inputs.extraWritable ?? []),
        ...cacheFolders(home),
      ]),
    ],
    allowedDomains: sandboxHosts(inputs.allowedHosts),
  };
}

/** The hosts a sandboxed Engineer may reach: the default list, then the configured ones. */
function sandboxHosts(extra: readonly string[] | undefined): string[] {
  return [...new Set([...DEFAULT_ALLOWED_HOSTS, ...(extra ?? [])])];
}

/**
 * The Claude Code settings of a sandboxed Engineer. `allowUnsandboxedCommands` is false, so
 * the model cannot ask to run a command outside the sandbox.
 */
export function sandboxSettings(inputs: SandboxInputs): Record<string, unknown> {
  return {
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      // The `.git` file of the worktree names the git folder that trusted git commands read.
      filesystem: {
        allowWrite: sandboxWritePaths(inputs),
        denyWrite: [join(inputs.worktree, ".git")],
      },
      // `strictAllowlist` fails a host outside the list with no prompt, also in bypass mode.
      network: { strictAllowlist: true, allowedDomains: sandboxHosts(inputs.allowedHosts) },
    },
  };
}

/** True for an ordinary Engineer: not a verifier, not a tester. Other roles get no sandbox. */
export function sandboxedTarget(target: SessionTarget): boolean {
  return target.role === "engineer" && target.verifier !== true && target.tester !== true;
}
