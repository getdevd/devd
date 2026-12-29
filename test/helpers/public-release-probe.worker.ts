// Probe of install.sh and release.sh for test/integration/scripts/public-release.test.ts.
//
// usage: bun test/helpers/public-release-probe.worker.ts --probe TREE --work DIR [--repo O/R]
//
// It runs the real Bash scripts of a source tree. Only the outside boundaries are stubs on PATH:
// `curl` (logs its URL, reaches no network), `gh` (logs each call, creates no release), `devd`
// and `bun` (must not be called). The release build is a stub (DEVD_RELEASE_BUILD_CMD), the lock
// is a temp folder, HOME is a temp folder. It prints the facts of both probes as one JSON line.
//   installer probe: install.sh with no DEVD_RELEASE_REPO and no base URL, and a log of the URLs.
//   release probe: the tree in a scratch git repo with a local bare origin and no tag; release.sh
//     runs twice, and the tags, the release calls and the install.sh asset are read back.
// biome-ignore lint/style/noRestrictedImports: a probe must run git and bash itself.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

type Run = { code: number; out: string; err: string };

function hostEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  return env;
}

function sh(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Run {
  const r = spawnSync(cmd[0] ?? "", cmd.slice(1), {
    cwd: opts.cwd,
    env: opts.env ?? hostEnv(),
    encoding: "utf8",
    timeout: 240_000,
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

function stub(dir: string, name: string, body: string): void {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}`);
  chmodSync(join(dir, name), 0o755);
}

/** PATH of the probes: the stubs first, then the host's own tools. */
function probePath(stubs: string): string {
  // hygiene-allow machine-env: the probe puts its stubs before the real PATH of the host.
  return `${stubs}:${process.env.PATH ?? ""}`;
}

type InstallerProbe = { code: number; urls: string[]; err: string };

/** Runs scripts/install.sh of `tree` with no repository set. `curl` is a stub that logs its URLs. */
function probeInstaller(
  tree: string,
  work: string,
  extraEnv: Record<string, string> = {},
): InstallerProbe {
  rmSync(work, { recursive: true, force: true });
  const stubs = join(work, "stubs");
  const home = join(work, "home");
  for (const d of [stubs, home]) mkdirSync(d, { recursive: true });
  const log = join(work, "curl.log");
  writeFileSync(log, "");
  // The last argument is the URL. The redirect probe gets a release page; any download fails.
  stub(
    stubs,
    "curl",
    `for a; do url=$a; done
echo "$url" >> "${log}"
case "$url" in */releases/latest) printf 'https://github.com/x/y/releases/tag/v9.9.9' ;; *) exit 22 ;; esac
`,
  );
  const env: Record<string, string> = {
    PATH: probePath(stubs),
    HOME: home,
    TERM: "dumb",
    ...extraEnv,
  };
  const r = sh(["bash", join(tree, "scripts/install.sh")], { cwd: work, env });
  const urls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { code: r.code, urls, err: r.err };
}

type ReleaseProbe = {
  codes: number[];
  errs: string[];
  localTags: string[];
  originTags: string[];
  creates: string[];
  syncs: string[];
  installShIdentical: boolean[];
  forbidden: string[];
};

/** Runs scripts/release.sh of `tree` twice in a scratch repo with a bare origin and no tag. */
function probeRelease(tree: string, work: string): ReleaseProbe {
  rmSync(work, { recursive: true, force: true });
  const seed = join(work, "seed");
  const origin = join(work, "origin.git");
  const stubs = join(work, "stubs");
  const state = join(work, "gh");
  const home = join(work, "home");
  const clone = join(work, "clone");
  for (const d of [seed, stubs, state, home]) mkdirSync(d, { recursive: true });
  const steps = join(work, "steps.log");
  const forbidden = join(work, "forbidden.log");
  const identical = join(work, "identical.log");
  for (const f of [steps, forbidden, identical]) writeFileSync(f, "");
  cpSync(tree, seed, {
    recursive: true,
    filter: (p) => !/(^|\/)(\.git|node_modules|dist)(\/|$)/.test(p.slice(tree.length)),
  });
  const installSh = join(seed, "scripts/install.sh");
  stub(
    stubs,
    "gh",
    `if [ "$2" = view ]; then [ -e "${state}/$3" ]; exit $?; fi
echo "gh $*" >> "${steps}"
for a in "$@"; do
  case "$a" in
    /*) cat -- "$a" > /dev/null || exit 1 ;;
  esac
  case "$a" in
    */install.sh) if cmp -s "$a" "${installSh}"; then echo yes >> "${identical}"; else echo no >> "${identical}"; fi ;;
  esac
done
: > "${state}/$3"
`,
  );
  stub(stubs, "devd", `echo "devd $*" >> "${steps}"\n`);
  stub(stubs, "bun", `echo "bun $*" >> "${forbidden}"\nexit 97\n`);
  stub(stubs, "build", `printf 'stub binary %s\\n' "$2" > "$1"\n`);
  const genv: Record<string, string> = {
    ...hostEnv(),
    ...GIT_ENV,
    HOME: home,
  };
  const git = (args: string[], cwd: string) => sh(["git", ...args], { cwd, env: genv });
  git(["init", "-q", "--bare", origin], work);
  git(["init", "-q", "-b", "main"], seed);
  git(["remote", "add", "origin", origin], seed);
  git(["add", "-A"], seed);
  git(["commit", "-q", "-m", "base"], seed);
  git(["push", "-q", "origin", "main"], seed);
  git(["clone", "-q", "--branch", "main", "--", origin, clone], work);
  const renv: Record<string, string> = {
    PATH: probePath(stubs),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    DEVD_RELEASE_LOCK_DIR: join(work, "release.lock"),
    DEVD_RELEASE_BUILD_CMD: `"${stubs}/build" "$1" "$2"`,
  };
  const codes: number[] = [];
  const errs: string[] = [];
  for (let i = 0; i < 2; i++) {
    const r = sh(["scripts/release.sh"], { cwd: clone, env: renv });
    codes.push(r.code);
    errs.push(r.err);
  }
  const lines = (f: string) => readFileSync(f, "utf8").split("\n").filter(Boolean);
  const tags = (dir: string) => git(["tag", "--list"], dir).out.split("\n").filter(Boolean);
  const all = lines(steps);
  return {
    codes,
    errs,
    localTags: tags(clone),
    originTags: tags(origin),
    creates: all.filter((l) => l.startsWith("gh release create")),
    syncs: all.filter((l) => l.startsWith("devd ")),
    installShIdentical: lines(identical).map((l) => l === "yes"),
    forbidden: lines(forbidden),
  };
}

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const tree = flag("--probe");
if (tree === undefined) throw new Error("usage: --probe TREE --work DIR [--repo O/R]");
const work = resolve(flag("--work") ?? ".");
const repo = flag("--repo");
const installer = probeInstaller(
  resolve(tree),
  join(work, "installer"),
  repo === undefined ? {} : { DEVD_RELEASE_REPO: repo },
);
const release = probeRelease(resolve(tree), join(work, "release"));
console.log(JSON.stringify({ installer, release }));
