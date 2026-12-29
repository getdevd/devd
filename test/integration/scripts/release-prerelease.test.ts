/**
 * scripts/release.sh makes every release a pre-release. A fresh clone of a small fixture repo
 * with a local bare `origin`; stubs on PATH stand in for `gh`, `devd` and `bun`, and a stub
 * build command stands in for the compile. The `gh` stub keeps the state of each release.
 */
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STEP_MS = 30_000;
const BUDGET = 130_000;
const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

async function fixture() {
  const root = tempDir();
  const seed = join(root, "seed");
  const origin = join(root, "origin.git");
  const stubs = join(root, "stubs");
  const state = join(root, "gh-state");
  const calls = join(root, "gh-calls.log");
  const home = join(root, "home");
  for (const d of [seed, stubs, state, home]) mkdirSync(d);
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
    return res.stdout;
  };
  mkdirSync(join(seed, "plugin", ".claude-plugin"), { recursive: true });
  mkdirSync(join(seed, ".claude-plugin"));
  mkdirSync(join(seed, "scripts"));
  writeFileSync(join(seed, "package.json"), '{\n  "version": "1.0.0"\n}\n');
  writeFileSync(
    join(seed, "plugin", ".claude-plugin", "plugin.json"),
    '{\n  "version": "1.0.0"\n}\n',
  );
  writeFileSync(join(seed, ".claude-plugin", "marketplace.json"), '{\n  "version": "1.0.0"\n}\n');
  writeFileSync(join(seed, ".gitignore"), "dist/\n");
  for (const s of ["release.sh", "install.sh"])
    cpSync(join(REPO_ROOT, "scripts", s), join(seed, "scripts", s));
  // `release view` succeeds when the tag has a state file. `release create` writes
  // "prerelease=true|false" there and reads each asset. Every call is logged.
  writeFileSync(
    join(stubs, "gh"),
    `#!/bin/sh
echo "gh $*" >> "${calls}"
if [ "$2" = view ]; then [ -e "${state}/$3" ]; exit $?; fi
if [ "$2" = create ]; then
  pre=false
  for a in "$@"; do
    [ "$a" = --prerelease ] && pre=true
    case "$a" in /*) cat -- "$a" > /dev/null || exit 1 ;; esac
  done
  echo "prerelease=$pre" > "${state}/$3"
  exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(stubs, "devd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(stubs, "bun"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
  writeFileSync(join(stubs, "stub-build"), '#!/bin/sh\nprintf "stub %s\\n" "$2" > "$1"\n', {
    mode: 0o755,
  });
  await git(["init", "-q", "--bare", origin], root);
  await git(["init", "-q", "-b", "main"], seed);
  await git(["remote", "add", "origin", origin], seed);
  await git(["add", "-A"], seed);
  await git(["commit", "-q", "-m", "base"], seed);
  await git(["tag", "v1.2.3"], seed);
  writeFileSync(join(seed, "landed.txt"), "a landed change\n");
  await git(["add", "-A"], seed);
  await git(["commit", "-q", "-m", "landing"], seed);
  const landed = (await git(["rev-parse", "HEAD"], seed)).trim();
  await git(["push", "-q", "origin", "main", "--tags"], seed);
  let clones = 0;
  const clone = async () => {
    const dir = join(root, `clone-${clones++}`);
    await git(["clone", "-q", "--branch", "main", "--", origin, dir], root);
    await git(["checkout", "-q", "--detach", landed], dir);
    return dir;
  };
  const release = (dir: string) =>
    exec({
      cmd: "scripts/release.sh",
      args: [],
      purpose: "test: release.sh",
      timeoutMs: STEP_MS,
      cwd: dir,
      env: childEnv(home, {
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: withPath(stubs),
        DEVD_RELEASE_LOCK_DIR: join(root, "release.lock"),
        DEVD_RELEASE_BUILD_CMD: `"${join(stubs, "stub-build")}" "$1" "$2"`,
      }),
    });
  return {
    clone,
    release,
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : []),
    releases: () => {
      return Object.fromEntries(
        readdirSync(state).map((t) => [t, readFileSync(join(state, t), "utf8").trim()]),
      );
    },
  };
}

describe("release.sh pre-release", () => {
  test(
    "gh release create gets --prerelease",
    async () => {
      const f = await fixture();
      expect((await f.release(await f.clone())).exitCode).toBe(0);
      const creates = f.calls().filter((c) => c.startsWith("gh release create"));
      expect(creates.length).toBe(1);
      expect(creates[0]?.split(" ")).toContain("--prerelease");
    },
    BUDGET,
  );

  test(
    "two runs at the same commit leave one release, still a pre-release, and no release edit",
    async () => {
      const f = await fixture();
      expect((await f.release(await f.clone())).exitCode).toBe(0);
      expect(f.releases()).toEqual({ "v1.2.4": "prerelease=true" });
      expect((await f.release(await f.clone())).exitCode).toBe(0);
      expect(f.releases()).toEqual({ "v1.2.4": "prerelease=true" });
      expect(f.calls().filter((c) => c.startsWith("gh release edit"))).toEqual([]);
    },
    BUDGET,
  );
});
