import { lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { err } from "../../core/result.ts";
import { run } from "../../core/run.ts";
import { sessionBaseEnv } from "../runner.ts";

const VERIFY_PROFILE = "devd_verify";
const VERIFY_TOOLS = ["bun", "node", "uv", "devd"];
// devd-temp-allow: these paths exist only inside the verifier's private mount namespace.
const PRIVATE_TMP = "/tmp";
// devd-temp-allow: an independent, private second temporary directory for test fixtures.
const PRIVATE_VAR_TMP = "/var/tmp";
const VERIFIER_USER = "devd-verifier";

function writePrivateIdentity(scratch: string): string {
  const identity = join(scratch, "identity");
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  mkdirSync(identity, { mode: 0o700 });
  writeFileSync(
    join(identity, "passwd"),
    `${VERIFIER_USER}:x:${uid}:${gid}::${scratch}:/bin/sh\n`,
    {
      flag: "wx",
      mode: 0o600,
    },
  );
  writeFileSync(join(identity, "group"), `${VERIFIER_USER}:x:${gid}:\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return identity;
}

function privateLinuxArgs(
  scratch: string,
  cwd: string,
  path: string,
  gitDir: string,
  identity: string,
  comparison?: string,
): string[] {
  const checkout = dirname(gitDir);
  const args = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind-try",
    "/bin",
    "/bin",
    "--ro-bind-try",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind-try",
    "/etc/ld.so.cache",
    "/etc/ld.so.cache",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/dev/shm",
    "--tmpfs",
    PRIVATE_TMP,
    "--tmpfs",
    PRIVATE_VAR_TMP,
    "--bind",
    scratch,
    scratch,
    "--ro-bind",
    identity,
    identity,
    "--ro-bind",
    join(identity, "passwd"),
    "/etc/passwd",
    "--ro-bind",
    join(identity, "group"),
    "/etc/group",
    // Anchor the checkout too, so repository code cannot rename the parent of the Git mount.
    "--bind",
    checkout,
    checkout,
    "--ro-bind",
    gitDir,
    gitDir,
    ...(comparison === undefined ? [] : ["--bind", comparison, comparison]),
    "--chdir",
    cwd,
  ];
  const tools = new Map<string, string>();
  for (const name of [...VERIFY_TOOLS, "awk"]) {
    const tool = Bun.which(name, { PATH: path });
    if (tool !== null && isAbsolute(tool)) tools.set(tool, realpathSync(tool));
  }
  for (const [tool, target] of tools) {
    if (!tool.startsWith("/usr/") || !target.startsWith("/usr/")) {
      args.push("--ro-bind", target, tool);
    }
    if (!lstatSync(tool).isSymbolicLink()) continue;
    const alias = readlinkSync(tool);
    if (alias.startsWith("/etc/alternatives/")) args.push("--ro-bind", target, alias);
  }
  return args;
}

function verifyPermissions(
  codex: string,
  scratch: string,
  path: string,
  network: boolean,
  gitDir?: string,
  comparison?: string,
) {
  const roots = new Map([
    [":minimal", "read"],
    ["/usr", "read"],
    [":workspace_roots", "write"],
    [scratch, "write"],
  ]);
  for (const tool of [codex, ...VERIFY_TOOLS.map((name) => Bun.which(name, { PATH: path }))]) {
    if (tool === null || !isAbsolute(tool)) continue;
    roots.set(tool, "read");
    roots.set(realpathSync(tool), "read");
  }
  if (gitDir !== undefined) roots.set(gitDir, "read");
  if (comparison !== undefined) roots.set(comparison, "write");
  const filesystem = [...roots].map(([root, mode]) => `${JSON.stringify(root)}="${mode}"`);
  return [
    "-c",
    `permissions.${VERIFY_PROFILE}.filesystem={${filesystem.join(",")}}`,
    "-c",
    `permissions.${VERIFY_PROFILE}.network.enabled=${network}`,
  ];
}

const GATE_ENV = [
  "DEVD_TEST_RUN_JOBS",
  "DEVD_TEST_RUN_FILE_JOBS",
  "DEVD_TEST_OVERRUN_FILE",
  "DEVD_TEST_LOAD_FILE",
  "DEVD_TEST_ADMISSION_FILE",
  "DEVD_VERIFY_PID",
  "DEVD_VERIFY_RUNNING",
];

function comparisonCheckout(root: string | undefined, cwd: string): string | undefined {
  if (root === undefined) return undefined;
  const path = realpathSync(cwd);
  const parts = relative(realpathSync(root), path).split(sep);
  if (
    parts.length !== 5 ||
    parts[0] !== "tmp" ||
    parts[1] !== "verify-base" ||
    parts[4] !== "checkout"
  )
    return undefined;
  return path;
}

/**
 * Runs only the repository commands of a trusted verification process in its
 * sandbox. Git worktree administration and result storage stay in the trusted parent.
 */
export function sandboxCodexVerify(
  codex: string,
  scratch: string,
  network: boolean,
  exec: typeof run = run,
  gitDir?: string,
  audited = false,
  platform = process.platform,
  ownerScanned = false,
  comparisonRoot?: string,
): typeof run {
  const privateLinux = platform === "linux" && !network && gitDir !== undefined;
  const identity = privateLinux ? writePrivateIdentity(scratch) : null;
  const auditEnv = audited ? { DEVD_VERIFIER_AUDITED_BUN_LOCK: "1" } : {};
  const ownerScanEnv = ownerScanned ? { DEVD_VERIFIER_OWNER_SCAN_PASSED: "1" } : {};
  return (req, deps) => {
    if (req.cwd === undefined)
      return Promise.resolve(
        err({
          kind: "invalid-request",
          detail: "verification has no checkout",
        }),
      );
    const env: Record<string, string> = {
      ...codexVerifyEnv(req.env ?? {}),
      ...auditEnv,
      ...ownerScanEnv,
    };
    const path = env.PATH ?? "";
    const comparison = comparisonCheckout(comparisonRoot, req.cwd);
    if (identity !== null && gitDir !== undefined) {
      const bwrap = Bun.which("bwrap", { PATH: path });
      if (bwrap === null)
        return Promise.resolve(
          err({
            kind: "invalid-request",
            detail: "offline Linux verification requires bubblewrap",
          }),
        );
      return exec(
        {
          ...req,
          cmd: bwrap,
          args: [
            ...privateLinuxArgs(scratch, req.cwd, path, gitDir, identity, comparison),
            "--",
            req.cmd,
            ...(req.args ?? []),
          ],
          env: {
            ...env,
            DEVD_TEST_RUN_REPORTS: join(scratch, "test-reports"),
            HOME: scratch,
            TMPDIR: PRIVATE_TMP,
            USER: VERIFIER_USER,
          },
        },
        deps,
      );
    }
    return exec(
      {
        ...req,
        cmd: codex,
        args: [
          "sandbox",
          "-P",
          VERIFY_PROFILE,
          "-C",
          req.cwd,
          ...verifyPermissions(codex, scratch, path, network, gitDir, comparison),
          "--",
          req.cmd,
          ...(req.args ?? []),
        ],
        env: {
          ...env,
          HOME: scratch,
          CODEX_HOME: join(scratch, "codex"),
          TMPDIR: scratch,
        },
      },
      deps,
    );
  };
}

function codexVerifyEnv(source: Record<string, string>): Record<string, string> {
  const env = sessionBaseEnv(source);
  for (const name of Object.keys(env)) {
    if (name === "DEVD_HOME" || name === "CLAUDE_CONFIG_DIR" || name.startsWith("XDG_"))
      delete env[name];
  }
  for (const name of GATE_ENV) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
