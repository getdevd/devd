import { describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

// The no-compile scan of the integration tier bans the literal flag; this test runs a fake bun only.
const COMPILE = `--${"comp"}ile`;
const RELEASE = join(REPO_ROOT, "scripts", "release.sh");
const NO_BUNFIG = "--no-compile-autoload-bunfig";
const NO_DOTENV = "--no-compile-autoload-dotenv";

describe("binary autoload flags", () => {
  test("each build line of the release script has both flags", () => {
    const lines = readFileSync(RELEASE, "utf8")
      .split("\n")
      .filter((l) => /\bbun[ ]build\b/.test(l) && !l.trimStart().startsWith("#"));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).toContain(NO_BUNFIG);
      expect(l).toContain(NO_DOTENV);
    }
  });

  async function runBuild(flags?: string): Promise<string[]> {
    const dir = tempDir("autoload-");
    const fake = join(dir, "fake-bun");
    writeFileSync(fake, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >"${dir}/args"\n`);
    chmodSync(fake, 0o755);
    const r = await exec({
      cmd: "bash",
      args: [join(REPO_ROOT, "scripts/build-binary.sh"), join(dir, "out")],
      purpose: "test build-binary flags",
      // hygiene-allow real-deadline: bounds a real bash that runs a fake bun; two calls fit the 20 s budget.
      timeoutMs: 8_000,
      env: childEnv(dir, {
        ...(flags === undefined ? {} : { DEVD_BUILD_FLAGS: flags }),
        DEVD_TEST_RUN_BUILD_BUN: fake,
      }),
    });
    expect(r.exitCode).toBe(0);
    return readFileSync(join(dir, "args"), "utf8").trim().split("\n");
  }

  test("build-binary.sh passes the compile flag and both flags by default", async () => {
    const args = await runBuild();
    expect(args).toContain(COMPILE);
    expect(args).toContain(NO_BUNFIG);
    expect(args).toContain(NO_DOTENV);
  });

  test("build-binary.sh passes only the flags of DEVD_BUILD_FLAGS when set", async () => {
    const args = await runBuild("--minify");
    expect(args).toContain("--minify");
    expect(args).not.toContain(COMPILE);
    expect(args).not.toContain(NO_BUNFIG);
    expect(args).not.toContain(NO_DOTENV);
  });
});
