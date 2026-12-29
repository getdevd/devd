/**
 * Provenance for a harness trial: sha256 of the candidate binary, installer and
 * plugin, and the machine alias. It reads no environment variable and runs no
 * process, so no host name, user name or HOME enters the result.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export interface Provenance {
  binary_sha256: string;
  installer_sha256: string;
  plugin_sha256: string;
  machine: string;
}

export function sha256File(path: string): string {
  if (!existsSync(path)) throw new Error(`missing file: ${path}`);
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function collectProvenance(opts: {
  binary: string;
  installer: string;
  plugin: string;
  machine: string;
}): Provenance {
  if (opts.machine === "") throw new Error("empty machine");
  return {
    binary_sha256: sha256File(opts.binary),
    installer_sha256: sha256File(opts.installer),
    plugin_sha256: sha256File(opts.plugin),
    machine: opts.machine,
  };
}
