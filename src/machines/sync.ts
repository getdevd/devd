import { mkdirSync } from "node:fs";
import { join } from "node:path";
import installScript from "../../scripts/install.sh" with { type: "text" };
import { type Clock, systemClock } from "../core/clock.ts";
import { HQ_MACHINE } from "../core/config.ts";
import { acquireLock, describeLockError } from "../core/locks.ts";
import type { SessionRow, Store } from "../core/store.ts";
import { versionOfOutput } from "../core/version.ts";
import type { Transport } from "../remote/transport.ts";

/** The longest a `devd --version` or `claude plugin list` read may take. */
const READ_TIMEOUT_MS = 20_000;
/** The longest an install may take: it downloads the release. */
const INSTALL_TIMEOUT_MS = 300_000;

export type SyncDeps = {
  readonly transport: Transport;
  readonly store: Pick<Store, "getMachinePower"> & {
    readonly liveSessions: () => readonly Pick<SessionRow, "machine" | "status">[];
  };
  /** Versions the release gate rejected: never "newer", so a sync replaces them. */
  readonly rejected?: ReadonlySet<string> | undefined;
  /** The plugin id from `release.plugin_id`; absent: the plugin step is skipped. */
  readonly pluginId?: string | undefined;
  /** The GitHub repo of the release, as `install.sh` needs it: `DEVD_RELEASE_REPO`, else `release.repo`. */
  readonly releaseRepo?: string | undefined;
  /** Waits before the one retry of a failed `claude plugin list`; absent: sleeps 2000 ms. */
  readonly wait?: (() => Promise<void>) | undefined;
  /** The timer below the default wait; absent: the system clock. A test injects it. */
  readonly clock?: Pick<Clock, "sleep"> | undefined;
};

/** How long the default wait lasts: a plugin install write ends within seconds. */
const PLUGIN_RETRY_WAIT_MS = 2000;

/** What one read of `devd --version` found: the trimmed version, or why there is none. */
type Read =
  | { readonly kind: "version"; readonly text: string }
  | { readonly kind: "error" }
  | {
      readonly kind: "none";
    };

async function readVersion(
  alias: string,
  deps: SyncDeps,
): Promise<{ read: Read; errorKind?: string }> {
  const res = await deps.transport.exec(alias, ["devd", "--version"], {
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (!res.ok) return { read: { kind: "error" }, errorKind: res.error.kind };
  const text = versionOfOutput(res.value.stdout);
  if (res.value.exitCode !== 0 || text === "") return { read: { kind: "none" } };
  return { read: { kind: "version", text } };
}

/** A version sync compares: `major.minor.patch`, each part `0` or 1 to 15 digits with no leading zero. */
const VERSION_GRAMMAR = /^(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})\.(0|[1-9]\d{0,14})$/;

/** True when `v` is a version sync compares. */
export function isSyncVersion(v: string): boolean {
  return VERSION_GRAMMAR.test(v);
}

/** Compares two `major.minor.patch` versions as numbers. Null when either is not one. */
export function compareVersions(a: string, b: string): number | null {
  if (!isSyncVersion(a) || !isSyncVersion(b)) return null;
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** What the plugin list says about devd-next: no entry, its version, or why it cannot be read. */
export type PluginState =
  | { readonly kind: "none" }
  | { readonly kind: "version"; readonly text: string }
  | { readonly kind: "unreadable"; readonly reason: string };

/** The scan state of one `claude plugin list` output, as `read_plugin_version` keeps it. */
type Scan = { active: boolean; matches: number; fields: number; value: string; bad: string | null };

function closeEntry(scan: Scan): void {
  if (scan.active && scan.fields === 0) scan.bad ??= "no Version field";
  if (scan.active && scan.fields > 1) scan.bad ??= `${scan.fields} Version fields`;
}

function scanLine(scan: Scan, line: string, pluginId: string): void {
  if (/^\s*❯\s/.test(line)) {
    closeEntry(scan);
    scan.active = line.replace(/^\s*❯\s+/, "").trimEnd() === pluginId;
    if (scan.active) {
      scan.matches++;
      scan.fields = 0;
    }
    return;
  }
  if (line.trim() === pluginId) {
    scan.bad ??= `bare ${pluginId} line`;
    return;
  }
  if (!scan.active || !/^\s*Version/.test(line)) return;
  scan.fields++;
  if (!/^\s+Version:\s*\S/.test(line)) {
    scan.bad ??= `malformed Version line: ${line.trim()}`;
    return;
  }
  scan.value = line.replace(/^\s+Version:\s*/, "").trimEnd();
}

/**
 * Parses `claude plugin list` output with the rules of `read_plugin_version` in
 * scripts/install.sh, and also refuses a version that is not `major.minor.patch`.
 */
export function parsePluginList(
  exitCode: number | null,
  stdout: string,
  pluginId: string,
): PluginState {
  if (exitCode !== 0) return { kind: "unreadable", reason: `claude plugin list exit ${exitCode}` };
  const scan: Scan = { active: false, matches: 0, fields: 0, value: "", bad: null };
  for (const line of stdout.split("\n")) scanLine(scan, line, pluginId);
  closeEntry(scan);
  if (scan.matches > 1)
    return { kind: "unreadable", reason: `${scan.matches} ${pluginId} entries` };
  if (scan.bad !== null) return { kind: "unreadable", reason: scan.bad };
  if (scan.matches === 0) return { kind: "none" };
  if (!isSyncVersion(scan.value))
    return { kind: "unreadable", reason: `version ${scan.value} is not major.minor.patch` };
  return { kind: "version", text: scan.value };
}

type PluginRead = { ok: true; state: PluginState } | { ok: false; errorKind: string };

/**
 * Reads the plugin list. A non-zero exit may come from a plugin install that writes on the
 * same host, so it is read once more after a wait. A transport error or a bad list is not retried.
 */
export async function readPlugin(
  alias: string,
  pluginId: string,
  deps: SyncDeps,
): Promise<PluginRead> {
  const list = () =>
    deps.transport.exec(alias, ["claude", "plugin", "list"], { timeoutMs: READ_TIMEOUT_MS });
  let res = await list();
  if (res.ok && res.value.exitCode !== 0) {
    const clock = deps.clock ?? systemClock;
    await (deps.wait ?? (() => clock.sleep(PLUGIN_RETRY_WAIT_MS)))();
    res = await list();
  }
  if (!res.ok) return { ok: false, errorKind: res.error.kind };
  return { ok: true, state: parsePluginList(res.value.exitCode, res.value.stdout, pluginId) };
}

function lastLine(text: string): string | null {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const last = lines[lines.length - 1];
  return last === undefined ? null : last.trim();
}

/**
 * With the binary at `version`, reads the plugin: a final result, or the old plugin state
 * that the install starts from.
 */
async function pluginBeforeInstall(
  alias: string,
  pluginId: string | undefined,
  version: string,
  deps: SyncDeps,
): Promise<{ done: true; result: string } | { done: false; from: string }> {
  if (pluginId === undefined) return { done: true, result: `ok ${version}` };
  const plugin = await readPlugin(alias, pluginId, deps);
  if (!plugin.ok) return { done: true, result: `failed: ${plugin.errorKind}` };
  const s = plugin.state;
  if (s.kind === "unreadable")
    return { done: true, result: `failed: plugin unreadable: ${s.reason}` };
  if (s.kind === "none") return { done: false, from: "plugin none" };
  const cmp = compareChecked(s.text, version);
  if (cmp === 0) return { done: true, result: `ok ${version}` };
  if (cmp !== null && cmp > 0 && deps.rejected?.has(s.text) !== true)
    return { done: true, result: `kept plugin ${s.text} (newer than ${version})` };
  return { done: false, from: `plugin ${s.text}` };
}

/** After a successful install: null when binary and plugin are both at `version`, else why not. */
async function checkAfterInstall(
  alias: string,
  pluginId: string | undefined,
  version: string,
  deps: SyncDeps,
): Promise<string | null> {
  const second = await readVersion(alias, deps);
  if (second.read.kind === "error") return `failed: ${second.errorKind} after install`;
  if (second.read.kind !== "version" || second.read.text !== version)
    return `failed: still ${second.read.kind === "version" ? second.read.text : "none"} after install`;
  if (pluginId === undefined) return null;
  const plugin = await readPlugin(alias, pluginId, deps);
  if (!plugin.ok) return `failed: ${plugin.errorKind} after install`;
  const s = plugin.state;
  if (s.kind === "unreadable") return `failed: plugin unreadable after install: ${s.reason}`;
  if (s.kind !== "version" || s.text !== version)
    return `failed: plugin still ${s.kind === "version" ? s.text : "none"} after install`;
  return null;
}

/** Compares two texts only when both match the grammar: a text outside it is never compared. */
function compareChecked(a: string, b: string): number | null {
  return isSyncVersion(a) && isSyncVersion(b) ? compareVersions(a, b) : null;
}

/** True when the machine has `gh` and its login works. A missing `gh` or a failed call is false. */
async function ghReady(alias: string, deps: SyncDeps): Promise<boolean> {
  const res = await deps.transport.exec(alias, ["gh", "auth", "status"], {
    timeoutMs: READ_TIMEOUT_MS,
  });
  return res.ok && res.value.exitCode === 0;
}

async function removeDir(alias: string, dir: string, deps: SyncDeps): Promise<void> {
  await deps.transport.exec(alias, ["rm", "-rf", "--", dir], { timeoutMs: READ_TIMEOUT_MS });
}

/** Runs one command on the machine: null on success, else the transport error or the last stderr line. */
async function stepFailure(
  alias: string,
  argv: string[],
  timeoutMs: number,
  name: string,
  deps: SyncDeps,
): Promise<string | null> {
  const res = await deps.transport.exec(alias, argv, { timeoutMs });
  if (!res.ok) return res.error.kind;
  if (res.value.exitCode === 0) return null;
  return lastLine(res.value.stderr) ?? `${name} exit ${res.value.exitCode}`;
}

/** Downloads the release into a new temp directory on the machine: its path, or the failed result. */
async function stageRelease(
  alias: string,
  version: string,
  repo: string,
  deps: SyncDeps,
): Promise<{ dir: string } | { failed: string }> {
  const mk = await deps.transport.exec(alias, ["mktemp", "-d"], { timeoutMs: READ_TIMEOUT_MS });
  if (!mk.ok) return { failed: `failed: ${mk.error.kind}` };
  const dir = mk.value.stdout.trim();
  if (mk.value.exitCode !== 0 || dir === "")
    return { failed: `failed: ${lastLine(mk.value.stderr) ?? `mktemp exit ${mk.value.exitCode}`}` };
  // install.sh reads <base>/v<version>/<asset>, so the assets go into that subdirectory.
  const sub = `${dir}/v${version}`;
  const why =
    (await stepFailure(alias, ["mkdir", "-p", "--", sub], READ_TIMEOUT_MS, "mkdir", deps)) ??
    (await stepFailure(
      alias,
      ["gh", "release", "download", `v${version}`, "--repo", repo, "--dir", sub],
      INSTALL_TIMEOUT_MS,
      "gh release download",
      deps,
    ));
  if (why === null) return { dir };
  await removeDir(alias, dir, deps);
  return { failed: `failed: ${why}` };
}

/**
 * Runs install.sh on the machine: null on success, else the failed result. A machine with a
 * working `gh` login stages the release first, so a private release repo needs no token in
 * install.sh; devd moves no credential.
 */
async function runInstall(alias: string, version: string, deps: SyncDeps): Promise<string | null> {
  const repo = deps.releaseRepo;
  if (repo === undefined || repo === "")
    return "failed: no release repo (set DEVD_RELEASE_REPO or release.repo)";
  let staged: string | null = null;
  if (await ghReady(alias, deps)) {
    const st = await stageRelease(alias, version, repo, deps);
    if ("failed" in st) return st.failed;
    staged = st.dir;
  }
  try {
    // The install runs on the target, so each value goes into its command, which the transport quotes.
    const env = [`DEVD_RELEASE_REPO=${repo}`];
    if (staged !== null) env.push(`DEVD_RELEASE_BASE_URL=file://${staged}`);
    const argv = ["env", ...env, "bash", "-s", "--", version];
    const install = await deps.transport.exec(alias, argv, {
      timeoutMs: INSTALL_TIMEOUT_MS,
      stdin: installScript,
    });
    if (!install.ok) return `failed: ${install.error.kind}`;
    if (install.value.exitCode !== 0)
      return `failed: ${lastLine(install.value.stderr) ?? `install.sh exit ${install.value.exitCode}`}`;
    return null;
  } finally {
    if (staged !== null) await removeDir(alias, staged, deps);
  }
}

/**
 * True when worker `alias` did not answer and runs no session: it needs no install now, and
 * the sync before its next spawn installs. HQ, a session on it, and a key or host-key fault
 * are never offline.
 */
function isOffline(alias: string, errorKind: string | undefined, deps: SyncDeps): boolean {
  if (alias === HQ_MACHINE) return false;
  if (errorKind !== "unreachable" && errorKind !== "timeout") return false;
  return !deps.store.liveSessions().some((r) => r.machine === alias && r.status !== "unreachable");
}

/** True when `binary` is newer than the target and the release gate did not reject it. */
function keepsNewer(binary: string, cmp: number | null, deps: SyncDeps): boolean {
  return cmp !== null && cmp > 0 && deps.rejected?.has(binary) !== true;
}

/**
 * Puts devd `version` on one machine and says what happened, as the text after `<alias>: `.
 * A binary already at `version` with the plugin missing or older still installs.
 */
export async function syncMachine(alias: string, version: string, deps: SyncDeps): Promise<string> {
  const power = deps.store.getMachinePower(alias)?.state;
  if (power === "stopped" || power === "stopping") return "skipped (stopped)";

  const first = await readVersion(alias, deps);
  if (first.read.kind === "error") {
    if (isOffline(alias, first.errorKind, deps)) return "skipped (offline)";
    return `failed: ${first.errorKind}`;
  }
  const binary = first.read.kind === "version" ? first.read.text : null;
  const binaryCmp = binary === null ? null : compareChecked(binary, version);
  if (binary !== null && keepsNewer(binary, binaryCmp, deps))
    return `kept ${binary} (newer than ${version})`;

  let from = binary ?? "none";
  if (binaryCmp === 0) {
    const plugin = await pluginBeforeInstall(alias, deps.pluginId, version, deps);
    if (plugin.done) return plugin.result;
    from = plugin.from;
  }

  const failed = await runInstall(alias, version, deps);
  if (failed !== null) return failed;

  const after = await checkAfterInstall(alias, deps.pluginId, version, deps);
  return after ?? `installed ${from} -> ${version}`;
}

/** The longest one sync waits for another sync of the same machine: two installs. */
const SYNC_LOCK_WAIT_MS = 2 * INSTALL_TIMEOUT_MS;

/**
 * `syncMachine` under the lock of that machine, so two syncs never install on one machine
 * at once. The second one waits, then reads the version again and usually finds it in place.
 */
export async function syncMachineLocked(
  alias: string,
  version: string,
  deps: SyncDeps,
  at: { readonly lockDir: string; readonly clock: Clock },
): Promise<string> {
  mkdirSync(at.lockDir, { recursive: true });
  const lock = await acquireLock(
    join(at.lockDir, `machine-sync-${encodeURIComponent(alias)}.lock`),
    { timeoutMs: SYNC_LOCK_WAIT_MS, pollMs: 1000 },
    { clock: at.clock },
  );
  if (!lock.ok) return `failed: ${describeLockError(lock.error)}`;
  try {
    return await syncMachine(alias, version, deps);
  } finally {
    lock.value.release();
  }
}
