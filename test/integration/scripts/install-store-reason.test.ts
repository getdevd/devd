/**
 * When install.sh cannot open the store with the new binary, the install error holds the
 * first 5 lines of the binary's stderr. The binary is a fake that answers `events` as set.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INSTALL_MS, install, machine } from "../../helpers/install-machine.ts";
import { lastingTempDir, tempDir } from "../../helpers/tmp.ts";

const VERSION = "1.2.3";
const FIXED =
  "could not open the devd store with the new binary; fix it, then run the install again";
const BUDGET_MS = INSTALL_MS + 10_000;

/** A fake binary: `--version` works, `events` prints `stderr` and exits with `code`. */
function fake(stderr: string[], code: number): string {
  const path = join(tempDir(), "devd");
  const lines = stderr.map((l) => `echo '${l}' >&2`).join("\n");
  writeFileSync(
    path,
    `#!/bin/sh\n[ "$1" = --version ] && { echo ${VERSION}; exit 0; }\n${lines}\nexit ${code}\n`,
    { mode: 0o755 },
  );
  return path;
}

/** A machine with a config and an old binary linked at ~/.local/bin/devd. */
function setup(stderr: string[], code: number) {
  const env = machine(
    VERSION,
    fake(stderr, code),
    false,
    true,
    lastingTempDir("devd-store-reason-", () => {}),
  );
  mkdirSync(join(env.home, ".devd"), { recursive: true });
  writeFileSync(join(env.home, ".devd", "config.json"), "{}");
  const old = join(env.root, "old-devd");
  writeFileSync(old, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  mkdirSync(join(env.home, ".local", "bin"), { recursive: true });
  const link = join(env.home, ".local", "bin", "devd");
  symlinkSync(old, link);
  return { env, link, old };
}

describe("install.sh names the reason when the store cannot be opened", () => {
  // hygiene-allow heavy-concurrent: the cases only run install.sh against a fake binary, each in its own machine.
  test.concurrent(
    "the error holds the fixed text and the first 5 lines, and the old link stays",
    async () => {
      const lines = [
        "models.engineer.11+ is an old key by criteria count",
        "line 2",
        "line 3",
        "line 4",
        "line 5",
        "line 6",
        "line 7",
      ];
      const { env, link, old } = setup(lines, 1);
      const { code, output } = await install(env, VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain(`${FIXED}\n${lines.slice(0, 5).join("\n")}`);
      expect(output).not.toContain("line 6");
      expect(readlinkSync(link)).toBe(old);
    },
    BUDGET_MS,
  );

  // hygiene-allow heavy-concurrent: the cases only run install.sh against a fake binary, each in its own machine.
  test.concurrent(
    "an empty reason leaves the fixed text alone",
    async () => {
      const { env } = setup([], 1);
      const { code, output } = await install(env, VERSION);
      expect(code).not.toBe(0);
      expect(output).toContain(`install.sh: ${FIXED}\n`);
      expect(output).not.toMatch(new RegExp(`${FIXED}[:\\n ]+\\S`));
    },
    BUDGET_MS,
  );

  // hygiene-allow heavy-concurrent: the cases only run install.sh against a fake binary, each in its own machine.
  test.concurrent(
    "a passing open keeps its stderr out of the install output",
    async () => {
      const { env } = setup(["MARKER-STDERR"], 0);
      const { code, output } = await install(env, VERSION);
      expect(code).toBe(0);
      expect(output).not.toContain("MARKER-STDERR");
      expect(existsSync(join(env.home, ".devd", "bin", VERSION, "devd"))).toBe(true);
    },
    BUDGET_MS,
  );
});
