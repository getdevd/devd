import type { SshTarget } from "../core/config.ts";
import { versionOfOutput } from "../core/version.ts";
import type { Transport, TransportError } from "./transport.ts";

/** What one machine check found: `result` is `ok`, `probe-failed exit <n>` or an error kind. */
export type MachineCheck = {
  readonly ok: boolean;
  readonly result: string;
  /** What to do about it; null when the check passed. */
  readonly fix: string | null;
  /** Printed after `result` when set. */
  readonly detail?: string;
};

/** How long a doctor probe may take, ssh connect included. */
const PROBE_TIMEOUT_MS = 20_000;

/** The fix for a failed path to a machine; `key` is the private key file of the target. */
function fixFor(error: TransportError, key: string, who: string): string {
  switch (error.kind) {
    case "unreachable":
      return `check ${who} in tailscale status`;
    case "key-rejected":
      return `install the public half of ${key} in ${who}'s authorized_keys`;
    case "host-key-changed":
      return `check ${who} was not replaced, then remove its line from known_hosts`;
    case "timeout":
      return `${who} did not answer: check it in tailscale status`;
    case "spawn-failed":
      return "install an ssh client";
    case "unknown-machine":
    case "invalid-request":
      return "check the machine list in the devd config";
    default:
      return error satisfies never;
  }
}

/** Runs `true` on a machine: `ok` only when the probe completes with exit code 0. */
export async function checkSsh(
  transport: Transport,
  machine: string,
  target: SshTarget,
  who: string,
): Promise<MachineCheck> {
  const res = await transport.exec(machine, ["true"], { timeoutMs: PROBE_TIMEOUT_MS });
  if (!res.ok)
    return {
      ok: false,
      result: res.error.kind,
      fix: fixFor(res.error, target.key, who),
    };
  if (res.value.exitCode === 0) return { ok: true, result: "ok", fix: null };
  return {
    ok: false,
    result: `probe-failed exit ${res.value.exitCode ?? `signal ${res.value.signal}`}`,
    fix: null,
  };
}

/** The fix for a devd on the ssh PATH that is not the running version. */
function versionFix(who: string, expected: string, path: string): string {
  return `on ${who} run scripts/install.sh ${expected}, or: sudo -n ln -sfn "$HOME/.devd/bin/${expected}/devd" ${path}`;
}

/**
 * Runs `command -v devd` on a machine over the same non-interactive ssh sessions use,
 * then `devd --version`: the devd found there must be `expected`, the one a session runs.
 */
export async function checkDevdOnPath(
  transport: Transport,
  machine: string,
  target: SshTarget,
  who: string,
  expected: string,
): Promise<MachineCheck> {
  const res = await transport.exec(machine, ["command", "-v", "devd"], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (!res.ok)
    return { ok: false, result: res.error.kind, fix: fixFor(res.error, target.key, who) };
  if (res.value.exitCode !== 0)
    return {
      ok: false,
      result: "devd-not-on-path",
      fix: "put devd on the non-interactive ssh PATH (for example a symlink in /usr/local/bin)",
    };
  const path = res.value.stdout.trim() || "devd";
  const ver = await transport.exec(machine, ["devd", "--version"], {
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  const fix = versionFix(who, expected, path);
  const found = ver.ok && ver.value.exitCode === 0 ? versionOfOutput(ver.value.stdout) : "";
  if (found === "")
    return {
      ok: false,
      result: "devd-version-unreadable",
      fix,
      detail: `${path} printed no version, this devd is ${expected}`,
    };
  if (found === expected) return { ok: true, result: "ok", fix: null };
  return {
    ok: false,
    result: "devd-version-mismatch",
    fix,
    detail: `${path} runs ${found}, this devd is ${expected}`,
  };
}
