/**
 * The channel call of `gh release create` in scripts/release.sh must not carry `--verify-tag`:
 * the channel repo holds no source tag. The source call keeps the flag. The real script runs in a
 * clone of a small fixture repo with a local bare origin; `gh`, `devd` and the build are stubs.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

/** One git command or the release run. Eight git commands and one run must fit in BUDGET: 9 x 12 s = 108 s. */
const STEP_MS = 12_000;
/** The budget of one test, within the 130 s tier cap. */
const BUDGET = 130_000;
const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** Runs release.sh and returns the `gh release create` calls it made, one line each. */
async function run(extra: Record<string, string>) {
  const root = tempDir();
  const seed = join(root, "seed");
  const stubs = join(root, "stubs");
  const home = join(root, "home");
  const origin = join(root, "origin.git");
  const calls = join(root, "calls.log");
  const state = join(root, "state");
  for (const d of [seed, stubs, home, state]) mkdirSync(d);
  const env = childEnv(home, GIT_ENV);
  const git = async (args: string[], cwd: string) => {
    const res = await exec({
      cmd: "git",
      args,
      purpose: "test: release fixture git",
      timeoutMs: STEP_MS,
      cwd,
      env,
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  };
  mkdirSync(join(seed, "plugin", ".claude-plugin"), { recursive: true });
  mkdirSync(join(seed, ".claude-plugin"));
  mkdirSync(join(seed, "scripts"));
  writeFileSync(join(seed, "package.json"), '{\n  "name": "fixture",\n  "version": "1.0.0"\n}\n');
  writeFileSync(
    join(seed, "plugin", ".claude-plugin", "plugin.json"),
    '{\n  "name": "fixture",\n  "version": "1.0.0"\n}\n',
  );
  writeFileSync(
    join(seed, ".claude-plugin", "marketplace.json"),
    '{\n  "plugins": [\n    {\n      "name": "fixture",\n      "version": "1.0.0"\n    }\n  ]\n}\n',
  );
  writeFileSync(join(seed, ".gitignore"), "dist/\n");
  for (const s of ["release.sh", "install.sh"])
    cpSync(join(REPO_ROOT, "scripts", s), join(seed, "scripts", s));
  // gh: `release view` fails (nothing is published); `release create` is logged.
  writeFileSync(
    join(stubs, "gh"),
    `#!/bin/sh\n[ "$2" = view ] && exit 1\necho "gh $*" >> "${calls}"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(stubs, "devd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(stubs, "stub-build"), `#!/bin/sh\nprintf 'bin\\n' > "$1"\n`, { mode: 0o755 });
  await git(["init", "-q", "--bare", origin], root);
  await git(["init", "-q", "-b", "main"], seed);
  await git(["remote", "add", "origin", origin], seed);
  await git(["add", "-A"], seed);
  await git(["commit", "-q", "-m", "base"], seed);
  await git(["tag", "v1.2.3"], seed);
  await git(["push", "-q", "origin", "main", "--tags"], seed);
  const dir = join(root, "clone");
  await git(["clone", "-q", "--branch", "main", "--", origin, dir], root);
  const res = await exec({
    cmd: "scripts/release.sh",
    args: [],
    purpose: "test: release.sh",
    timeoutMs: STEP_MS,
    cwd: dir,
    env: childEnv(home, {
      GIT_CONFIG_NOSYSTEM: "1",
      PATH: withPath(stubs),
      DEVD_RELEASE_LOCK_DIR: join(root, "release.lock"),
      ...extra,
      DEVD_RELEASE_BUILD_CMD: `"${join(stubs, "stub-build")}" "$1" "$2"`,
    }),
  });
  let lines: string[] = [];
  try {
    lines = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  } catch {}
  return { res, lines };
}

describe("release.sh channel call", () => {
  test(
    "the channel call has no --verify-tag and the source call has it",
    async () => {
      const { res, lines } = await run({ DEVD_CHANNEL_REPO: "o/channel" });
      expect(res.exitCode).toBe(0);
      expect(lines).toHaveLength(2);
      const channel = lines.filter((l) =>
        l.startsWith("gh release create v1.2.3 --repo o/channel"),
      );
      const source = lines.filter((l) => !l.includes("--repo"));
      expect(channel).toHaveLength(1);
      expect(source).toHaveLength(1);
      expect(channel[0]).not.toContain("--verify-tag");
      expect(source[0]).toContain("--verify-tag");
    },
    BUDGET,
  );

  test(
    "without DEVD_CHANNEL_REPO there is no channel call",
    async () => {
      const { res, lines } = await run({ DEVD_CHANNEL_REPO: "" });
      expect(res.exitCode).toBe(0);
      expect(lines).toHaveLength(1);
      expect(lines.some((l) => l.includes("--repo"))).toBe(false);
    },
    BUDGET,
  );
});
