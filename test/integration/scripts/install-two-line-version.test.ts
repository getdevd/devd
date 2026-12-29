/** install.sh compares line 1 of `--version` only: line 2 never hides a wrong version. */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PKG_VERSION } from "../../helpers/cli.ts";
import { INSTALL_MS, install, machine, smallBinary } from "../../helpers/install-machine.ts";

test(
  "installing a changed release succeeds with two-line --version output",
  async () => {
    const version = "9.9.9";
    const env = machine(version, smallBinary(`${version}; echo built: 2001-02-03`));
    const res = await install(env, version);
    expect(res.output).not.toContain("reports version");
    expect(existsSync(join(env.home, ".devd", "bin", version, "devd"))).toBe(true);
    expect(PKG_VERSION).not.toBe(version);
  },
  INSTALL_MS + 10_000,
);

test(
  "a wrong version on line 1 fails the install and links nothing",
  async () => {
    const version = "9.9.8";
    // Line 2 carries the expected version, so only a line-1 comparison can reject this binary.
    const env = machine(version, smallBinary(`9.0.0; echo built: ${version}`));
    const res = await install(env, version);
    expect(res.code).not.toBe(0);
    expect(res.output).toContain(`reports version 9.0.0, expected ${version}`);
    expect(existsSync(join(env.home, ".devd", "bin", version, "devd"))).toBe(false);
    expect(existsSync(join(env.home, ".local", "bin", "devd"))).toBe(false);
  },
  INSTALL_MS + 10_000,
);
