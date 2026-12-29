import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertNever } from "../../core/result.ts";

/**
 * What the Bash sandbox check found. When it passed, it recorded the Claude Code settings
 * that keep an Engineer's Bash writes inside its worktree, and every machine that runs
 * Engineers must have them in its user settings.
 */
export type SandboxFinding =
  | { readonly passed: false }
  | { readonly passed: true; readonly settings: Readonly<Record<string, unknown>> };

/**
 * The check's result for devd 1.5. It is not recorded as passed, so the Edit and Write
 * path deny is the only write boundary. When it passes, this holds its settings.
 */
export const SANDBOX_FINDING: SandboxFinding = { passed: false };

export type WriteBoundary =
  | { readonly kind: "sandbox"; readonly perSession?: true }
  | { readonly kind: "sandbox-missing"; readonly detail: string }
  | { readonly kind: "path-deny-only" };

export function describeWriteBoundary(boundary: WriteBoundary): string {
  switch (boundary.kind) {
    case "sandbox":
      if (boundary.perSession === true)
        return "Bash sandbox set at each Engineer start (writes: worktree, private git folder, caches), and the Edit and Write path deny";
      return "Bash sandbox with the recorded settings, and the Edit and Write path deny";
    case "sandbox-missing":
      return `the Bash sandbox settings are missing: ${boundary.detail}`;
    case "path-deny-only":
      return "Edit and Write path deny only (the Bash sandbox check did not pass)";
    default:
      return assertNever(boundary);
  }
}

function settingsPath(env: Readonly<Record<string, string | undefined>>): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return join(
    dir === undefined || dir === "" ? join(env.HOME ?? homedir(), ".claude") : dir,
    "settings.json",
  );
}

/** The first key path in `want` whose value `have` lacks, or null when `have` has them all. */
function missingKey(want: unknown, have: unknown, path: string): string | null {
  if (typeof want !== "object" || want === null || Array.isArray(want))
    return isDeepStrictEqual(want, have) ? null : path;
  if (typeof have !== "object" || have === null || Array.isArray(have)) return path;
  for (const [key, value] of Object.entries(want)) {
    const missing = missingKey(
      value,
      Object.getOwnPropertyDescriptor(have, key)?.value,
      `${path}.${key}`,
    );
    if (missing !== null) return missing;
  }
  return null;
}

/**
 * The boundary of a standalone macOS install: each Engineer starts in the Claude Bash sandbox
 * when `srt` is there, and a start is refused when it is not.
 */
export function macosWriteBoundary(srtInstalled: boolean): WriteBoundary {
  return srtInstalled
    ? { kind: "sandbox", perSession: true }
    : { kind: "sandbox-missing", detail: "srt is not installed, so an Engineer cannot start" };
}

/** Which write boundary an Engineer gets on this machine. */
export function writeBoundary(
  finding: SandboxFinding,
  env: Readonly<Record<string, string | undefined>>,
): WriteBoundary {
  if (!finding.passed) return { kind: "path-deny-only" };
  const path = settingsPath(env);
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return {
      kind: "sandbox-missing",
      detail: `cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const missing = missingKey(finding.settings, settings, "settings");
  return missing === null
    ? { kind: "sandbox" }
    : { kind: "sandbox-missing", detail: `${path} lacks ${missing}` };
}

/** The `@anthropic-ai/sandbox-runtime` version the host check names; the one a live probe ran. */
export const SRT_VERSION = "0.0.83";

export type SandboxProgram = "bwrap" | "socat" | "srt";
/** One sandbox check item: a program on PATH, or the user-namespace run. */
export type SandboxItem = SandboxProgram | "user namespaces";

/** What the sandbox check asks the host. Tests pass a fake. */
export type SandboxProbe = {
  readonly os: "linux" | "darwin";
  /** Whether the program is on PATH. */
  readonly has: (program: SandboxProgram) => boolean;
  /** Runs one command; the exit code, or null when it did not start or hit its limit. */
  readonly run: (argv: readonly string[]) => Promise<number | null>;
};

export type SandboxMissing = { readonly what: SandboxItem; readonly fix: string };
export type SandboxHostResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly missing: readonly SandboxMissing[] };

const SANDBOX_FIX: Record<SandboxItem, string> = {
  bwrap: "sudo apt-get install -y bubblewrap",
  socat: "sudo apt-get install -y socat",
  srt: `bun add -g @anthropic-ai/sandbox-runtime@${SRT_VERSION} && ln -sf "$HOME/.bun/bin/srt" "$HOME/.local/bin/srt"`,
  "user namespaces":
    "sudo sysctl -w kernel.unprivileged_userns_clone=1 kernel.apparmor_restrict_unprivileged_userns=0 # set the one your kernel has",
};

/** The headless Chromium programs the verifier may use, in the order it looks for them. */
export const BROWSER_PROGRAMS: readonly string[] = [
  "chrome-headless-shell",
  "chromium",
  "chromium-browser",
  "google-chrome",
];

/** The Playwright release whose headless shell the browser fix line installs. */
export const BROWSER_PLAYWRIGHT_VERSION = "1.62.0";

/** The fix line for a missing browser. It is user-level: no `sudo`, and devd never runs it. */
export const BROWSER_FIX = `npx playwright@${BROWSER_PLAYWRIGHT_VERSION} install chromium-headless-shell`;

/** A `sh -c` probe that exits 0 when a browser is on PATH or an executable one is in the Playwright cache. */
export const BROWSER_PROBE = `${BROWSER_PROGRAMS.map((p) => `command -v ${p} >/dev/null 2>&1`).join(" || ")} || { for f in "$HOME"/.cache/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell; do [ -x "$f" ] && [ -f "$f" ] && exit 0; done; exit 1; }`;

const BWRAP_RUN: readonly string[] = ["bwrap", "--ro-bind", "/", "/", "true"];
const PROGRAMS: readonly SandboxProgram[] = ["bwrap", "socat", "srt"];

/** The items of the check in report order. */
export function sandboxItems(os: "linux" | "darwin"): readonly SandboxItem[] {
  return os === "linux" ? ["bwrap", "socat", "srt", "user namespaces"] : ["srt"];
}

/** The sandbox tools a host needs: `bwrap`, `socat`, `srt` and user namespaces on Linux, `srt` on macOS. */
export async function sandboxHostCheck(probe: SandboxProbe): Promise<SandboxHostResult> {
  const missing: SandboxMissing[] = [];
  const programs: readonly SandboxProgram[] =
    probe.os === "linux" ? ["bwrap", "socat", "srt"] : ["srt"];
  for (const p of programs) if (!probe.has(p)) missing.push({ what: p, fix: SANDBOX_FIX[p] });
  if (probe.os === "linux" && probe.has("bwrap") && (await probe.run(BWRAP_RUN)) !== 0)
    missing.push({ what: "user namespaces", fix: SANDBOX_FIX["user namespaces"] });
  return missing.length === 0 ? { ok: true } : { ok: false, missing };
}

/**
 * The Linux check as a POSIX `sh` script for a machine over ssh. It prints one
 * `install sandbox <what>: <fix>` line per missing item and exits 1 when any is missing.
 */
export function sandboxCheckScript(): string {
  const line = (what: SandboxItem) =>
    `printf '%s\\n' 'install sandbox ${what}: ${SANDBOX_FIX[what]}'`;
  const lines = ["m=0"];
  for (const p of PROGRAMS) lines.push(`command -v ${p} >/dev/null 2>&1 || { ${line(p)}; m=1; }`);
  lines.push(
    `if command -v bwrap >/dev/null 2>&1; then ${BWRAP_RUN.join(" ")} >/dev/null 2>&1 || { ${line("user namespaces")}; m=1; }; fi`,
  );
  lines.push("exit $m");
  return lines.join("\n");
}
