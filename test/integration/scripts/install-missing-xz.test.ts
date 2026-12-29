/** scripts/install.sh on a host without xz: the error names xz and its package. */

import { describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PKG_VERSION } from "../../helpers/cli.ts";
import {
  INSTALL_MS,
  install,
  machine,
  SH_MS,
  smallBinary,
  toolsRelease,
} from "../../helpers/install-machine.ts";

const BUDGET = 4 * SH_MS + INSTALL_MS;

describe("install.sh without xz", () => {
  test(
    "names the missing xz and its package, and installs nothing",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION), false, false);
      const { env: toolsEnv } = await toolsRelease(env.root);
      rmSync(join(env.bin, "xz"), { force: true });
      expect(Bun.which("xz", { PATH: env.bin })).toBeNull();
      const { code, output } = await install(env, PKG_VERSION, toolsEnv);
      expect(code).not.toBe(0);
      expect(output).toContain("xz is missing");
      expect(output).toContain("xz-utils");
      expect(output).toContain("nothing installed");
      expect(existsSync(join(env.home, ".devd"))).toBe(false);
    },
    BUDGET,
  );

  test(
    "keeps the plain text when xz is present and the archive is bad",
    async () => {
      const env = machine(PKG_VERSION, smallBinary(PKG_VERSION), false, false);
      const { env: toolsEnv } = await toolsRelease(env.root);
      // A wrong archive with a matching checksum: the unpack fails with xz on PATH.
      const url = toolsEnv.DEVD_TOOLS_BASE_URL ?? "";
      const dir = url.replace("file://", "");
      const archive = (await Array.fromAsync(new Bun.Glob("**/shellcheck-*.tar.xz").scan(dir)))[0];
      await Bun.write(join(dir, archive ?? ""), "not an archive");
      const sum = new Bun.CryptoHasher("sha256").update("not an archive").digest("hex");
      const { code, output } = await install(env, PKG_VERSION, {
        ...toolsEnv,
        DEVD_SHELLCHECK_SHA256: sum,
      });
      expect(code).not.toBe(0);
      expect(output).toContain("could not unpack shellcheck; nothing installed");
      expect(output).not.toContain("xz-utils");
    },
    BUDGET,
  );
});
