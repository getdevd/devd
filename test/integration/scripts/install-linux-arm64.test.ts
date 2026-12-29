/** scripts/install.sh on an arm64 Linux host: a stub uname picks devd-linux-arm64. */

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PKG_VERSION } from "../../helpers/cli.ts";
import { install, machine, sha256, smallBinary } from "../../helpers/install-machine.ts";

describe("install.sh on linux arm64", () => {
  for (const arch of ["aarch64", "arm64"]) {
    test(`installs devd-linux-arm64 when uname -m says ${arch}`, async () => {
      const env = machine(PKG_VERSION, smallBinary("0.0.0"));
      const fixture = join(env.root, "release", `v${PKG_VERSION}`);
      const arm = join(fixture, "devd-linux-arm64");
      writeFileSync(
        arm,
        `#!/bin/sh\n# arm64 ${arch}\n[ "$1" = --version ] && echo ${PKG_VERSION}\nexit 0\n`,
        { mode: 0o755 },
      );
      writeFileSync(join(fixture, "checksums.txt"), `${sha256(arm)}  devd-linux-arm64\n`);
      const stub = join(env.bin, "uname");
      rmSync(stub, { force: true });
      writeFileSync(
        stub,
        `#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo ${arch} ;; *) echo Linux ;; esac\n`,
      );
      chmodSync(stub, 0o755);
      mkdirSync(join(env.home, ".local", "bin"), { recursive: true });
      const res = await install(env, PKG_VERSION, { DEVD_SKIP_PLUGIN: "1" });
      expect(res.output).not.toContain("install.sh:");
      expect(res.code).toBe(0);
      const installed = join(env.home, ".devd", "bin", PKG_VERSION, "devd");
      expect(readFileSync(installed)).toEqual(readFileSync(arm));
    }, 70_000);
  }
});
