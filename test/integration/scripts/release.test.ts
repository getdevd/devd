/**
 * scripts/release.sh in a fresh clone of a small fixture repo with a local bare `origin`,
 * the way the HQ tick runs it: detached at the landed commit, with no argument. Stubs on
 * PATH stand in for `gh`, `devd` and `bun`, and a stub build command (DEVD_RELEASE_BUILD_CMD)
 * stands in for the compile, so no test here compiles and nothing reaches GitHub. The stubs
 * log the order of the steps. The `bun` stub is the lint and test double: the script must
 * never call it, and every call is logged and fails.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, REPO_ROOT } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { lastingTempDir, tempDir } from "../../helpers/tmp.ts";

/** The longest one git command or one run of release.sh may take. */
const STEP_MS = 30_000;
/** The budget of one test, within the 130 s tier cap. */
const BUDGET = 130_000;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

const VERSION_FILES = [
  "package.json",
  "plugin/.claude-plugin/plugin.json",
  ".claude-plugin/marketplace.json",
];

type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * A repo whose newest release tag is v1.2.3, on the commit before the landed one. The version
 * files hold 1.0.0, an older version: the release commit is on the tag only.
 */
async function fixture(forget?: () => void) {
  const root = forget === undefined ? tempDir() : lastingTempDir("release-", forget);
  const seed = join(root, "seed");
  const origin = join(root, "origin.git");
  const stubs = join(root, "stubs");
  const state = join(root, "gh-state");
  const steps = join(root, "steps.log");
  const forbidden = join(root, "forbidden.log");
  const home = join(root, "home");
  for (const dir of [seed, stubs, state, home]) mkdirSync(dir);
  const fixtureEnv = childEnv(home, GIT_ENV);
  const git = async (args: readonly string[], cwd: string) => {
    const res = await exec({
      cmd: "git",
      args: [...args],
      purpose: "test: release fixture git",
      timeoutMs: STEP_MS,
      cwd,
      env: fixtureEnv,
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  };

  mkdirSync(join(seed, "plugin", ".claude-plugin"), { recursive: true });
  mkdirSync(join(seed, ".claude-plugin"));
  mkdirSync(join(seed, "scripts"));
  writeFileSync(
    join(seed, "package.json"),
    '{\n  "name": "fixture",\n  "version": "1.0.0",\n  "scripts": { "lint": "false", "test:gate": "false" }\n}\n',
  );
  writeFileSync(
    join(seed, "plugin", ".claude-plugin", "plugin.json"),
    '{\n  "name": "fixture",\n  "version": "1.0.0"\n}\n',
  );
  writeFileSync(
    join(seed, ".claude-plugin", "marketplace.json"),
    '{\n  "plugins": [\n    {\n      "name": "fixture",\n      "version": "1.0.0"\n    }\n  ]\n}\n',
  );
  writeFileSync(join(seed, ".gitignore"), "dist/\n");
  for (const script of ["release.sh", "install.sh"])
    cpSync(join(REPO_ROOT, "scripts", script), join(seed, "scripts", script));

  // gh: `release view` succeeds only after `release create` of that tag in that repo.
  // `release create` reads each asset path it gets and fails when one cannot be read.
  writeFileSync(
    join(stubs, "gh"),
    `#!/bin/sh
repo=origin
prev=
for a in "$@"; do
  [ "$prev" = --repo ] && repo=$(echo "$a" | tr / _)
  prev=$a
done
mark="${state}/$3@$repo"
if [ "$2" = view ]; then
  [ -e "$mark" ]
  exit $?
fi
for a in "$@"; do
  case "$a" in
    /*) cat -- "$a" > /dev/null || exit 1 ;;
  esac
done
echo "gh $* pushed=$(git --git-dir="${origin}" tag --list "$3")" >> "${steps}"
[ "$FAIL_STEP" = release ] && exit 6
[ "$FAIL_STEP" = channel ] && [ "$repo" != origin ] && exit 1
: > "$mark"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(stubs, "devd"),
    `#!/bin/sh
echo "devd $* released=$([ -e "${state}/v$3@origin" ] && echo yes || echo no)" >> "${steps}"
[ "$FAIL_STEP" = sync ] && exit 5
exit 0
`,
    { mode: 0o755 },
  );
  writeFileSync(join(stubs, "bun"), `#!/bin/sh\necho "bun $*" >> "${forbidden}"\nexit 97\n`, {
    mode: 0o755,
  });
  writeFileSync(
    join(stubs, "stub-build"),
    `#!/bin/sh
echo "build $2" >> "${steps}"
[ "$FAIL_STEP" = build ] && exit 9
printf 'stub binary %s\\n' "$2" > "$1"
`,
    { mode: 0o755 },
  );

  await git(["init", "-q", "--bare", origin], root);
  await git(["init", "-q", "-b", "main"], seed);
  await git(["remote", "add", "origin", origin], seed);
  await git(["add", "-A"], seed);
  await git(["commit", "-q", "-m", "base"], seed);
  for (const tag of ["v1.1.9", "v1.2.3", "vnext"]) await git(["tag", tag], seed);
  writeFileSync(join(seed, "landed.txt"), "a landed change\n");
  await git(["add", "-A"], seed);
  await git(["commit", "-q", "-m", "landing"], seed);
  const landed = (await git(["rev-parse", "HEAD"], seed)).trim();
  await git(["push", "-q", "origin", "main", "--tags"], seed);

  let clones = 0;
  /** A fresh clone, detached at the landed commit, as the deploy rule makes it. */
  const clone = async () => {
    const dir = join(root, `clone-${clones++}`);
    await git(["clone", "-q", "--branch", "main", "--", origin, dir], root);
    await git(["checkout", "-q", "--detach", landed], dir);
    return dir;
  };
  const lock = join(root, "release.lock");
  /** Runs release.sh in `dir`. The run has no git identity and its own lock directory. */
  const release = (dir: string, extra: Record<string, string> = {}, args: string[] = []) =>
    exec({
      cmd: "scripts/release.sh",
      args,
      purpose: "test: release.sh",
      timeoutMs: STEP_MS,
      cwd: dir,
      env: childEnv(home, {
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: withPath(stubs),
        DEVD_RELEASE_LOCK_DIR: lock,
        ...extra,
        DEVD_RELEASE_BUILD_CMD: `"${join(stubs, "stub-build")}" "$1" "$2"`,
      }),
    });
  const lines = (file: string) =>
    existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
  const refs = async (prefix: string) =>
    (await git(["for-each-ref", "--format=%(refname) %(objectname)", prefix], origin))
      .split("\n")
      .filter(Boolean);
  return {
    root,
    origin,
    landed,
    lock,
    git,
    clone,
    release,
    refs,
    steps: () => lines(steps),
    forbidden: () => lines(forbidden),
    clearSteps: () => writeFileSync(steps, ""),
    /** Marks the release of `tag` in `repo` as published, as `gh release create` would. */
    published: (tag: string, repo: string) =>
      writeFileSync(join(state, `${tag}@${repo.replaceAll("/", "_")}`), ""),
  };
}

const BUILDS = ["build bun-linux-x64", "build bun-darwin-arm64", "build bun-linux-arm64"];
const BUILT = [
  "checksums.txt",
  "devd-darwin-arm64",
  "devd-linux-arm64",
  "devd-linux-x64",
  "install.sh",
];
const CHANNEL = { DEVD_CHANNEL_REPO: "o/channel" };
/** The files in dist/<tag> of a checkout, sorted, or null when that folder does not exist. */
const distOf = (dir: string, tag: string) => {
  const out = join(dir, "dist", tag);
  return existsSync(out) ? readdirSync(out).sort() : null;
};
const assetsOf = (dir: string, tag: string) =>
  ["devd-linux-x64", "devd-darwin-arm64", "devd-linux-arm64", "checksums.txt", "install.sh"]
    .map((f) => join(dir, "dist", tag, f))
    .join(" ");
const createLine = (dir: string, tag: string) =>
  `gh release create ${tag} ${assetsOf(dir, tag)} --verify-tag --prerelease --title devd ${tag.slice(1)} --notes devd ${tag.slice(1)} pushed=${tag}`;

/** Asserts that origin holds the tags it had at the start and no other, on unchanged heads. */
async function expectNothingPushed(f: Fixture, heads: string[], tags: string[]) {
  expect(await f.refs("refs/heads")).toEqual(heads);
  expect(await f.refs("refs/tags")).toEqual(tags);
}

describe("scripts/release.sh", () => {
  test(
    "from a clone whose newest tag is v1.2.3 it tags v1.2.4 on a commit that sets only the three version fields, pushes the tag and no branch, runs no lint or test, and syncs after the release exists",
    async () => {
      const f = await fixture();
      const heads = await f.refs("refs/heads");
      const tags = await f.refs("refs/tags");
      const dir = await f.clone();
      const res = await f.release(dir);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim().split("\n").at(-1)).toBe("released v1.2.4");

      // Origin: the same branch on the same commit, the old tags and one new tag.
      expect(await f.refs("refs/heads")).toEqual(heads);
      expect(heads).toEqual([`refs/heads/main ${f.landed}`]);
      const after = await f.refs("refs/tags");
      expect(after.filter((r) => !tags.includes(r)).map((r) => r.split(" ")[0])).toEqual([
        "refs/tags/v1.2.4",
      ]);
      expect(after.length).toBe(tags.length + 1);

      // The tagged commit: one parent, the cloned commit; its diff is the three version lines.
      const parents = (await f.git(["rev-list", "--parents", "-n", "1", "v1.2.4"], f.origin))
        .trim()
        .split(" ");
      expect(parents.slice(1)).toEqual([f.landed]);
      const numstat = (await f.git(["diff", "--numstat", f.landed, "v1.2.4"], f.origin))
        .split("\n")
        .filter(Boolean);
      expect(numstat.sort()).toEqual(VERSION_FILES.map((p) => `1\t1\t${p}`).sort());
      const changed = (await f.git(["diff", "-U0", f.landed, "v1.2.4"], f.origin))
        .split("\n")
        .filter((l) => /^[+-](?![+-])/.test(l))
        .map((l) => l.replace(/\s+/g, " ").replace(/,$/, ""));
      expect(changed.sort()).toEqual(
        [
          ...VERSION_FILES.map(() => '- "version": "1.0.0"'),
          ...VERSION_FILES.map(() => '+ "version": "1.2.4"'),
        ].sort(),
      );
      // A host with no git identity still makes the commit.
      expect((await f.git(["log", "-1", "--format=%an|%s", "v1.2.4"], f.origin)).trim()).toBe(
        "devd release|Release 1.2.4",
      );

      // The order: build, then the tag is on origin when the release is created, then the sync.
      expect(f.steps()).toEqual([
        ...BUILDS,
        createLine(dir, "v1.2.4"),
        "devd machine sync 1.2.4 released=yes",
      ]);
      // The build output is removed after the release.
      expect(distOf(dir, "v1.2.4")).toBeNull();
      // The lint and test double was never called.
      expect(f.forbidden()).toEqual([]);
      expect(existsSync(f.lock)).toBe(false);
    },
    BUDGET,
  );

  test.each([
    { step: "build", ran: BUILDS.slice(0, 1), tagged: false },
    { step: "push", ran: BUILDS, tagged: false },
    { step: "release", ran: [...BUILDS, "gh"], tagged: true },
    {
      step: "sync",
      ran: [...BUILDS, "gh", "devd machine sync 1.2.4 released=yes"],
      tagged: true,
    },
  ])(
    "a failing $step step exits non-zero and no later step runs",
    async ({ step, ran, tagged }) => {
      const f = await fixture();
      const heads = await f.refs("refs/heads");
      const tags = await f.refs("refs/tags");
      const dir = await f.clone();
      // A push to a path that does not exist fails; the fetch still reads the real origin.
      if (step === "push")
        await f.git(["remote", "set-url", "--push", "origin", join(f.root, "absent.git")], dir);
      const res = await f.release(dir, { FAIL_STEP: step });
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout).not.toContain("released v1.2.4");
      expect(f.steps()).toEqual(ran.map((s) => (s === "gh" ? createLine(dir, "v1.2.4") : s)));
      // A failure after the build keeps every built file.
      if (step !== "build") expect(distOf(dir, "v1.2.4")).toEqual(BUILT);
      expect(await f.refs("refs/heads")).toEqual(heads);
      expect((await f.refs("refs/tags")).length).toBe(tags.length + (tagged ? 1 : 0));
      expect(f.forbidden()).toEqual([]);
      expect(existsSync(f.lock)).toBe(false);
    },
    BUDGET,
  );

  test(
    "a second run at the same cloned commit, after a first that published, creates no second tag and exits 0 after the sync",
    async () => {
      const f = await fixture();
      expect((await f.release(await f.clone())).exitCode).toBe(0);
      const heads = await f.refs("refs/heads");
      const tags = await f.refs("refs/tags");
      f.clearSteps();
      const res = await f.release(await f.clone());
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("released v1.2.4");
      // No build and no second release: only the sync runs again.
      expect(f.steps()).toEqual(["devd machine sync 1.2.4 released=yes"]);
      await expectNothingPushed(f, heads, tags);
      expect(f.forbidden()).toEqual([]);
    },
    BUDGET,
  );

  test(
    "a rerun after a release create that failed finishes that release on the same tag",
    async () => {
      const f = await fixture();
      expect((await f.release(await f.clone(), { FAIL_STEP: "release" })).exitCode).not.toBe(0);
      const tags = await f.refs("refs/tags");
      f.clearSteps();
      const dir = await f.clone();
      const res = await f.release(dir);
      expect(res.exitCode).toBe(0);
      expect(f.steps()).toEqual([
        ...BUILDS,
        createLine(dir, "v1.2.4"),
        "devd machine sync 1.2.4 released=yes",
      ]);
      expect(await f.refs("refs/tags")).toEqual(tags);
    },
    BUDGET,
  );

  test(
    "a rerun in the same checkout after a tag push that failed pushes the tag and finishes",
    async () => {
      const f = await fixture();
      const dir = await f.clone();
      const origin = (await f.git(["remote", "get-url", "origin"], dir)).trim();
      await f.git(["remote", "set-url", "--push", "origin", join(f.root, "absent.git")], dir);
      expect((await f.release(dir)).exitCode).not.toBe(0);
      expect((await f.refs("refs/tags")).some((r) => r.includes("v1.2.4"))).toBe(false);
      expect(distOf(dir, "v1.2.4")).toEqual(BUILT);
      await f.git(["remote", "set-url", "--push", "origin", origin], dir);
      const res = await f.release(dir);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("released v1.2.4");
      expect((await f.refs("refs/tags")).some((r) => r.includes("v1.2.4"))).toBe(true);
      expect(distOf(dir, "v1.2.4")).toBeNull();
    },
    BUDGET,
  );

  test.each([
    { name: "both releases exist", origin: true, channel: true },
    { name: "only the origin release exists", origin: true, channel: false },
    { name: "only the channel release exists", origin: false, channel: true },
  ])(
    "a rerun when $name finishes with no build output left",
    async ({ origin, channel }) => {
      const f = await fixture();
      // The first run pushes the tag and stops before any release is created.
      expect((await f.release(await f.clone(), { FAIL_STEP: "release" })).exitCode).not.toBe(0);
      if (origin) f.published("v1.2.4", "origin");
      if (channel) f.published("v1.2.4", CHANNEL.DEVD_CHANNEL_REPO);
      f.clearSteps();
      const dir = await f.clone();
      const res = await f.release(dir, CHANNEL);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim().split("\n").at(-1)).toBe("released v1.2.4");
      const creates = f.steps().filter((s) => s.startsWith("gh release create"));
      expect(creates.length).toBe(Number(!origin) + Number(!channel));
      if (origin && channel) expect(existsSync(join(dir, "dist"))).toBe(false);
      expect(distOf(dir, "v1.2.4")).toBeNull();
    },
    BUDGET,
  );

  test(
    "a failed channel release keeps the build output, and a retry in the same checkout removes it",
    async () => {
      const f = await fixture();
      const dir = await f.clone();
      const failed = await f.release(dir, { ...CHANNEL, FAIL_STEP: "channel" });
      expect(failed.exitCode).not.toBe(0);
      expect(failed.stdout).not.toContain("released v1.2.4");
      expect(distOf(dir, "v1.2.4")).toEqual(BUILT);
      const res = await f.release(dir, CHANNEL);
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim().split("\n").at(-1)).toBe("released v1.2.4");
      expect(distOf(dir, "v1.2.4")).toBeNull();
    },
    BUDGET,
  );

  test(
    "an argument, a held lock (after its wait) or a dirty tree refuses before any step",
    async () => {
      const f = await fixture();
      const heads = await f.refs("refs/heads");
      const tags = await f.refs("refs/tags");
      const dir = await f.clone();

      const withArg = await f.release(dir, {}, ["1.2.4"]);
      expect(withArg.exitCode).toBe(1);
      expect(withArg.stderr).toContain(
        "(no argument: the version is the newest tag plus one patch)",
      );

      mkdirSync(f.lock);
      const locked = await f.release(dir, { RELEASE_LOCK_WAIT_SECONDS: "0" });
      expect(locked.exitCode).toBe(75);
      expect(locked.stderr.split("\n")).toContain("release lock busy");
      // The lock of the other run is never removed.
      expect(existsSync(f.lock)).toBe(true);

      const other = join(f.root, "other.lock");
      writeFileSync(join(dir, "untracked.txt"), "x\n");
      const dirty = await f.release(dir, { DEVD_RELEASE_LOCK_DIR: other });
      expect(dirty.exitCode).toBe(1);
      expect(dirty.stderr).toContain("the working tree is dirty");
      expect(existsSync(other)).toBe(false);

      expect(f.steps()).toEqual([]);
      await expectNothingPushed(f, heads, tags);
    },
    BUDGET,
  );

  test(
    "with DEVD_CHANNEL_REPO the channel release gets the binaries, the checksums and the installer; another file refuses before the tag",
    async () => {
      const f = await fixture();
      const tags = await f.refs("refs/tags");
      const heads = await f.refs("refs/heads");
      const refused = await f.release(await f.clone(), {
        DEVD_CHANNEL_REPO: "o/channel",
        DEVD_CHANNEL_EXTRA_FILE: join(f.root, "notes.txt"),
      });
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain("the channel does not allow notes.txt");
      expect(f.steps()).toEqual(BUILDS);
      await expectNothingPushed(f, heads, tags);

      f.clearSteps();
      const dir = await f.clone();
      const res = await f.release(dir, { DEVD_CHANNEL_REPO: "o/channel" });
      expect(res.exitCode).toBe(0);
      const out = join(dir, "dist", "v1.2.4");
      const channel = ["devd-darwin-arm64", "devd-linux-x64", "devd-linux-arm64", "checksums.txt"]
        .map((n) => join(out, n))
        .join(" ");
      expect(f.steps()).toEqual([
        ...BUILDS,
        createLine(dir, "v1.2.4"),
        `gh release create v1.2.4 --repo o/channel ${channel} ${join(out, "install.sh")} --prerelease --title devd 1.2.4 --notes devd 1.2.4 pushed=v1.2.4`,
        "devd machine sync 1.2.4 released=yes",
      ]);
    },
    BUDGET,
  );
});

/** Sets the version of each file in a clone and commits that, as a release card would. */
async function setVersions(f: Fixture, dir: string, versions: readonly string[]) {
  VERSION_FILES.forEach((file, i) => {
    const path = join(dir, file);
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(/"version": "[^"]*"/, `"version": "${versions[i]}"`),
    );
  });
  await f.git(["commit", "-q", "-a", "-m", "set version"], dir);
  return f.git(["show-ref", "--head", "-d"], dir);
}

const NEXT_STATES: readonly { name: string; versions: readonly string[] }[] = [
  {
    name: "hold the next version with a letter for each dot",
    versions: ["1x2x4", "1x2x4", "1x2x4"],
  },
  { name: "hold a later version", versions: ["1.5.0", "1.5.0", "1.5.0"] },
  { name: "hold three older versions that differ", versions: ["1.0.0", "1.1.0", "1.0.0"] },
  {
    name: "hold a second version field, a malformed one",
    versions: ['1.0.0",\n  "version": "9.0.0-beta', "1.0.0", "1.0.0"],
  },
  {
    name: "hold the next version and a second field with no space",
    versions: ["1.2.4", '1.2.4",\n  "version":"9.0.0-beta', "1.2.4"],
  },
  {
    name: "hold the next version and a second field that is a number",
    versions: ["1.2.4", '1.2.4",\n  "version": 9,\n  "x": "', "1.2.4"],
  },
  { name: "mix the old and the next version", versions: ["1.0.0", "1.2.4", "1.2.4"] },
  { name: "hold the next version", versions: ["1.2.4", "1.2.4", "1.2.4"] },
];

describe("release.sh when the files hold the next version already", () => {
  // The fixture, one clone per file state and the refs of each are made before the tests,
  // so a test makes three calls that wait on a deadline: the run and two reads. The
  // refusals run at once, then the tagging test, since its tag changes the newest tag.
  let f: Fixture | undefined;
  const states = new Map<string, { dir: string; before: string }>();
  let tagsBefore: string[] = [];
  beforeAll(async () => {
    const x = await fixture(() => {
      f = undefined;
      states.clear();
    });
    f = x;
    const base = await x.clone();
    await Promise.all(
      NEXT_STATES.map(async ({ name, versions }, i) => {
        const dir = join(x.root, `state-${i}`);
        cpSync(base, dir, { recursive: true });
        states.set(name, { dir, before: await setVersions(x, dir, versions) });
      }),
    );
    tagsBefore = await x.refs("refs/tags");
  }, BUDGET);
  const state = (name: string) => {
    const s = states.get(name);
    if (f === undefined || s === undefined) throw new Error("the fixture was not built");
    return { f, ...s, env: { DEVD_RELEASE_LOCK_DIR: `${s.dir}.lock` } };
  };

  test.concurrent.each(NEXT_STATES.slice(0, 7))(
    "files that $name are refused, with no commit and no tag",
    async ({ name }) => {
      const { f: x, dir, before, env } = state(name);
      const res = await x.release(dir, env);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr + res.stdout).toContain("did not change exactly one line");
      // HEAD, every branch and every tag are as they were, here and on origin.
      expect(await x.git(["show-ref", "--head", "-d"], dir)).toBe(before);
      expect(await x.refs("refs/tags")).toEqual(tagsBefore);
    },
    BUDGET,
  );

  test(
    "it makes no version commit and tags the checked-out commit",
    async () => {
      const { f: x, dir, before, env } = state("hold the next version");
      const head = before.split("\n")[0]?.split(" ")[0];
      const res = await x.release(dir, env);
      expect(res.exitCode).toBe(0);
      // HEAD is the saved commit, and the tag peels to it.
      const after = await x.git(["show-ref", "--head", "-d"], dir);
      expect(after.split("\n")[0]?.split(" ")[0]).toBe(head);
      expect(after).toContain(`${head} refs/tags/v1.2.4^{}`);
      expect(x.forbidden()).toEqual([]);
    },
    BUDGET,
  );
});
