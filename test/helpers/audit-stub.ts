/**
 * A controlled `bun audit`: a stub `bun` first on PATH that answers `bun audit` with a
 * recorded response (audit-response.txt and audit-exit.txt in a recording directory)
 * and hands every other command to the real Bun. Tests of scripts/audit.sh and of the
 * lint gate's audit check use it, so their result never depends on the live advisory
 * service. The live audit runs only on purpose: test/live/audit.live.ts (bun run test:live:audit).
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./cli.ts";
import { tool } from "./env.ts";
import { tempDir } from "./tmp.ts";

/** The recordings checked in next to the audit fixture lockfiles. */
export const RECORDINGS = join(REPO_ROOT, "test/fixtures/audit");

export type AuditStub = {
  /** Put this directory first on PATH. */
  readonly bin: string;
  /** The stub writes `args` (one per line) and `seen.lock` here when `bun audit` runs. */
  readonly seen: string;
};

/**
 * A stub whose `bun audit` replays the recording in `recording`. It lives in `root`: pass
 * a directory that outlives the test when other tests run at once, since the end of one
 * test removes the plain temp dirs of all of them.
 */
export function auditStub(recording: string, root = tempDir()): AuditStub {
  const bin = join(root, "bin");
  const seen = join(root, "seen");
  mkdirSync(bin);
  mkdirSync(seen);
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const script = [
    "#!/bin/sh",
    'if [ "$1" = audit ]; then',
    `  printf '%s\\n' "$@" > ${q(join(seen, "args"))}`,
    `  ${q(tool("cp"))} bun.lock ${q(join(seen, "seen.lock"))}`,
    `  ${q(tool("cat"))} ${q(join(recording, "audit-response.txt"))}`,
    `  exit "$(${q(tool("cat"))} ${q(join(recording, "audit-exit.txt"))})"`,
    "fi",
    `exec ${q(process.execPath)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(join(bin, "bun"), script);
  chmodSync(join(bin, "bun"), 0o755);
  return { bin, seen };
}

/** A recording made on the spot: `response` printed, then exit `code`. */
export function recording(response: string, code: number): string {
  const dir = tempDir();
  writeFileSync(join(dir, "audit-response.txt"), response);
  writeFileSync(join(dir, "audit-exit.txt"), `${code}\n`);
  return dir;
}
