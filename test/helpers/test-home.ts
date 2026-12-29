/**
 * Sets HOME to a new empty temporary directory for the whole test run, so no test writes
 * into the devd home (`$HOME/.devd`) that the starting HOME names. test/setup.ts imports
 * this first, so it runs before any other module loads. The directory is removed after each
 * test file and when the process ends. Children of a test inherit the new HOME.
 *
 * Bun's `os.homedir()` keeps the HOME of the process start, so code that falls back to it
 * (an empty env) would still find the real home. `node:os` is replaced by a copy whose
 * `homedir` follows `process.env.HOME`.
 */
import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

const real = { ...os };
/** The HOME the run started with, for a test that reads a file the machine keeps there. */
export const startHome = real.homedir();
// A child with a fresh HOME still finds the machine's own Bun download cache.
process.env.BUN_INSTALL_CACHE_DIR ??= join(startHome, ".bun/install/cache");

// hygiene-allow temp-dir: this makes the run's HOME, before the temp helpers can load.
const home = realpathSync(mkdtempSync(join(real.tmpdir(), "devd-test-home-")));
// hygiene-allow machine-env: this sets the run's HOME.
process.env.HOME = home;
// hygiene-allow machine-env: the home that code finds without an env follows HOME.
const homedir = (): string => process.env.HOME ?? startHome;
mock.module("node:os", () => ({ ...real, homedir, default: { ...real, homedir } }));

/** Makes the run's HOME again after a file's end removed it; the next file of the process needs it. */
export function ensureTestHome(): void {
  mkdirSync(home, { recursive: true });
}

/** Removes the run's HOME. The gate counts a temp directory left behind as a failure. */
export function removeTestHome(): void {
  rmSync(home, { recursive: true, force: true });
}

process.on("exit", removeTestHome);
