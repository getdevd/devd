/**
 * A machine for scripts/install.sh: an empty HOME, a minimal PATH and a fixture release
 * directory. The release holds a binary under the asset name install.sh picks for this
 * OS and CPU (devd-linux-x64 on the Linux VM, devd-darwin-arm64 on a Mac), so the same
 * tests run on both. PATH holds only a short list of system tools linked from /usr/bin,
 * /bin, /usr/sbin and /sbin, plus a stub `claude`: no Homebrew, Python or jq is reachable.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec, linkInto, REPO_ROOT } from "./cli.ts";
import { childEnv } from "./env.ts";
import { tempDir } from "./tmp.ts";

const SYSTEM_TOOLS = [
  "bash",
  "sh",
  "env",
  "curl",
  "uname",
  "mktemp",
  "rm",
  "mkdir",
  "cp",
  "mv",
  "ln",
  "chmod",
  "awk",
  "grep",
  "cat",
  "dirname",
  "readlink",
  "sha256sum",
  "tar",
  "xz",
  "gzip",
  "find",
  "flock",
];
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** The longest install.sh may take: it downloads from a file:// URL and copies one file. */
export const INSTALL_MS = 60_000;
/** The longest one shell command run as a hook would be may take. */
export const SH_MS = 15_000;

export function asset(): string {
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `devd-${os}-${arch}`;
}

export const sha256 = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

export type Machine = {
  root: string;
  home: string;
  bin: string;
  claudeLog: string;
  baseUrl: string;
};

/**
 * A tiny executable release asset: it answers `--version` with `reports` and does
 * nothing else. Enough for every install.sh case that never runs the installed devd.
 */
export function smallBinary(reports: string): string {
  const path = join(tempDir(), "devd");
  writeFileSync(path, `#!/bin/sh\n[ "$1" = --version ] && echo ${reports}\nexit 0\n`, {
    mode: 0o755,
  });
  return path;
}

/**
 * A machine whose fixture release `version` holds `binary`. With `tamper`, the release
 * binary's last byte is flipped after checksums.txt is written. Unless `withTools` is
 * false, stub `shellcheck` and `gitleaks` are on PATH, so install.sh downloads no tool.
 * `root` is the machine's directory: pass one that outlives the test when cases run at once,
 * since each test's end removes the plain temp dirs of every case in flight.
 */
export function machine(
  version: string,
  binary: string,
  tamper = false,
  withTools = true,
  root = tempDir(),
): Machine {
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  for (const tool of SYSTEM_TOOLS) {
    const found = Bun.which(tool, { PATH: SYSTEM_PATH });
    if (found !== null) linkInto(bin, tool, found);
  }
  if (!existsSync(join(bin, "sha256sum"))) {
    const shasum = Bun.which("shasum", { PATH: SYSTEM_PATH });
    if (shasum !== null) linkInto(bin, "shasum", shasum);
  }
  if (withTools) {
    for (const tool of ["shellcheck", "gitleaks"])
      writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const claudeLog = join(root, "claude.log");
  // `--version` answers like the real CLI (install.sh checks it); every other call is logged.
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\n[ "$1" = "--version" ] && { echo "2.1.0 (Claude Code)"; exit 0; }\nprintf '%s\\n' "$*" >> "${claudeLog}"\ncase "$1 $2" in\n  "plugin list") if [ -f "${root}/plugin-text" ]; then cat "${root}/plugin-text"; elif [ -f "${root}/plugin-version" ]; then printf 'Installed plugins:\\n\\n  ❯ devd-next@devd-next\\n    Version: %s\\n    Scope: user\\n    Status: ✔ enabled\\n' "$(cat "${root}/plugin-version")"; else echo 'No plugins installed.'; fi ;;\n  "plugin install"|"plugin update") echo "${version}" > "${root}/plugin-version" ;;\nesac\nexit 0\n`,
    { mode: 0o755 },
  );

  const release = join(root, "release", `v${version}`);
  const target = join(release, asset());
  mkdirSync(release, { recursive: true });
  copyFileSync(binary, target);
  writeFileSync(join(release, "checksums.txt"), `${sha256(target)}  ${asset()}\n`);
  if (tamper) {
    const bytes = readFileSync(target);
    const last = bytes.length - 1;
    bytes[last] = (bytes[last] ?? 0) ^ 0xff;
    writeFileSync(target, bytes);
  }
  return { root, home, bin, claudeLog, baseUrl: `file://${join(root, "release")}` };
}

/** The version pinned in install.sh for a tool. */
function pinnedVersion(name: "SHELLCHECK" | "GITLEAKS"): string {
  const text = readFileSync(join(REPO_ROOT, "scripts/install.sh"), "utf8");
  const found = new RegExp(`^${name}_VERSION=(\\S+)$`, "m").exec(text)?.[1];
  if (found === undefined) throw new Error(`install.sh pins no ${name} version`);
  return found;
}

/** The asset names install.sh picks for this OS and CPU. */
function toolAssets(): { shellcheck: string; gitleaks: string } {
  const mac = process.platform === "darwin";
  const arm = process.arch === "arm64";
  return {
    shellcheck: `${mac ? "darwin" : "linux"}.${arm ? "aarch64" : "x86_64"}`,
    gitleaks: `${mac ? "darwin" : "linux"}_${arm ? "arm64" : "x64"}`,
  };
}

async function tar(args: string[], cwd: string): Promise<void> {
  const res = await exec({ cmd: "tar", args, purpose: "test: tar", timeoutMs: SH_MS, cwd });
  if (res.exitCode !== 0) throw new Error(`tar ${args.join(" ")}: ${res.stderr}`);
}

/**
 * A stub download server for the tools: file:// URLs laid out as GitHub lays out
 * releases, holding a tar.xz with a stub `shellcheck` and a tar.gz with a stub `gitleaks`.
 * `env` is the environment that points install.sh at it, with the matching sha256 values.
 */
export async function toolsRelease(machineRoot: string): Promise<{
  env: Record<string, string>;
}> {
  const assets = toolAssets();
  const sc = pinnedVersion("SHELLCHECK");
  const gl = pinnedVersion("GITLEAKS");
  const server = join(machineRoot, "tools");
  const scDir = join(server, "koalaman/shellcheck/releases/download", `v${sc}`);
  const glDir = join(server, "gitleaks/gitleaks/releases/download", `v${gl}`);
  const build = join(machineRoot, "tools-build");
  mkdirSync(join(build, `shellcheck-v${sc}`), { recursive: true });
  mkdirSync(scDir, { recursive: true });
  mkdirSync(glDir, { recursive: true });
  const stub = (name: string) => `#!/bin/sh\necho stub ${name}\n`;
  writeFileSync(join(build, `shellcheck-v${sc}`, "shellcheck"), stub("shellcheck"));
  writeFileSync(join(build, "gitleaks"), stub("gitleaks"));
  const scArchive = join(scDir, `shellcheck-v${sc}.${assets.shellcheck}.tar.xz`);
  const glArchive = join(glDir, `gitleaks_${gl}_${assets.gitleaks}.tar.gz`);
  await tar(["-cJf", scArchive, `shellcheck-v${sc}`], build);
  await tar(["-czf", glArchive, "gitleaks"], build);
  return {
    env: {
      DEVD_TOOLS_BASE_URL: `file://${server}`,
      DEVD_SHELLCHECK_SHA256: sha256(scArchive),
      DEVD_GITLEAKS_SHA256: sha256(glArchive),
    },
  };
}

export async function install(
  env: Machine,
  version: string,
  extraEnv: Record<string, string> = {},
) {
  const res = await exec({
    cmd: join(env.bin, "bash"),
    args: [join(REPO_ROOT, "scripts/install.sh"), version],
    purpose: "test: install.sh",
    timeoutMs: INSTALL_MS,
    env: childEnv(env.home, {
      PATH: env.bin,
      DEVD_RELEASE_BASE_URL: env.baseUrl,
      DEVD_RELEASE_REPO: "example-handle2/devd-next",
      // Never the host's real /usr/local/bin/devd: by default nothing is at the path.
      DEVD_SYSTEM_LINK: join(env.root, "no-system-link", "devd"),
      DEVD_SKIP_SYSTEM_LINK: "1",
      ...extraEnv,
    }),
  });
  return { code: res.exitCode, output: `${res.stdout}\n${res.stderr}` };
}

/** Runs `command` the way a hook would: the machine's HOME and its PATH. */
export async function sh(env: Machine, command: string) {
  return exec({
    cmd: join(env.bin, "sh"),
    args: ["-c", command],
    purpose: "test: run as a hook would",
    timeoutMs: SH_MS,
    env: childEnv(env.home, { PATH: `${env.home}/.local/bin:${env.bin}` }),
  });
}
