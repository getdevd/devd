import cleanupScript from "../../scripts/disk-cleanup.sh" with { type: "text" };
import { type Config, cleanupGcOf } from "../core/config.ts";
import { standaloneInstall } from "../core/stand-in.ts";
import type { Transport } from "../remote/transport.ts";
import { diskBudget, diskThresholds } from "./disk.ts";

type CleanupDisk = NonNullable<Config["machines"]>[string]["disk"];

/** The longest the install of the cleanup may take on one machine. */
const CLEANUP_INSTALL_TIMEOUT_MS = 30_000;

/** The most hours between two runs: a cron hour step holds only up to 24. */
const MAX_INTERVAL_HOURS = 24;

/** True when the config names `machines` or `hq`: devd alone uses each machine of such a fleet. */
export const fleetInstall = (config: Config): boolean => !standaloneInstall(config);

/** The garbage-collection settings of `cleanup` in the config, as the cron entries pass them. */
export type CleanupGc = {
  retention_days?: number | undefined;
  transcripts?: "archive" | "delete" | undefined;
  transcript_archive_days?: number | undefined;
};

/**
 * The cron entries of the cleanup: one run every `intervalHours` hours (default 1, at minute 17)
 * and one at boot. Refuses a value under 1, over 24 or not a whole number.
 */
export function cleanupCron(
  intervalHours = 1,
  disk?: CleanupDisk,
  gc?: CleanupGc,
  fleet = false,
): string {
  if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > MAX_INTERVAL_HOURS) {
    throw new Error(
      `cleanup.interval_hours must be a whole number from 1 to ${MAX_INTERVAL_HOURS}: ${intervalHours}`,
    );
  }
  const hours = intervalHours === 1 ? "*" : `*/${intervalHours}`;
  const command = `${cleanupCommand(disk, gc, fleet)} >/dev/null 2>&1`;
  return [`17 ${hours} * * * ${command}`, `@reboot ${command}`].join("\n");
}

/**
 * The shell command that runs the installed cleanup once with `--apply`, with the settings
 * of the cron entries: the cron line adds only the discard of its output. `fleet` says that the
 * machine is part of a fleet (see `fleetInstall`): only then may the run clean what devd does
 * not own (docker, the system tmp folder, the Claude folders of the user).
 */
export function cleanupCommand(disk?: CleanupDisk, gc?: CleanupGc, fleet = false): string {
  const { warningBytes, criticalBytes } = diskThresholds(disk);
  const environment =
    disk === undefined
      ? ""
      : [
          `DEVD_CLEANUP_WARNING_BYTES=${warningBytes}`,
          `DEVD_CLEANUP_FLOOR_BYTES=${criticalBytes}`,
          `DEVD_CLEANUP_CACHE_KEEP_STORAGE=${disk.docker_cache_keep_gb ?? 5}GB`,
          "",
        ].join(" ");
  const settings = cleanupGcOf(gc);
  const gcEnvironment =
    gc === undefined
      ? ""
      : [
          `DEVD_CLEANUP_RETENTION_DAYS=${settings.retention_days}`,
          `DEVD_CLEANUP_TRANSCRIPTS=${settings.transcripts}`,
          `DEVD_CLEANUP_TRANSCRIPT_ARCHIVE_DAYS=${settings.transcript_archive_days}`,
          "",
        ].join(" ");
  const scope = fleet ? "DEVD_CLEANUP_SCOPE=machine " : "";
  return `${scope}${environment}${gcEnvironment}$HOME/.devd/bin/disk-cleanup.sh --apply`;
}

/** The longest one repair run of the cleanup may take: under the 15 minutes a repair has. */
const CLEANUP_RUN_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs the installed cleanup once on `alias`, as the cron line does. Says whether it exited 0;
 * the caller reads the disk itself, so the exit status alone judges nothing.
 */
export async function runCleanup(
  alias: string,
  transport: Transport,
  disk?: CleanupDisk,
  gc?: CleanupGc,
  fleet = false,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  const res = await transport.exec(
    alias,
    ["sh", "-c", `${cleanupCommand(disk, gc, fleet)} >/dev/null 2>&1`],
    { timeoutMs: CLEANUP_RUN_TIMEOUT_MS },
  );
  if (!res.ok) return { ok: false, detail: `failed: ${res.error.kind}` };
  return res.value.exitCode === 0
    ? { ok: true, detail: "exit 0" }
    : { ok: false, detail: `exit ${res.value.exitCode}` };
}

/** The entries with the default interval. */
export const CLEANUP_CRON = cleanupCron();

/**
 * An awk filter that prints each cron line that does not run `docker ... prune` as a command.
 * It reads quotes, backslashes and `#` comments as a shell does, splits commands at `;`, `&`, `|`,
 * `(` and `)`, skips the time fields, variable assignments and `sudo`, and then reads the
 * docker global options and checks that the subcommand is `builder|image|system|container|volume`
 * followed by `prune`. A line that
 * only holds that text in quotes or in a comment is kept. It holds no single quote, so it can
 * sit in single quotes in the install script.
 */
const KEEP_NON_PRUNE_AWK = String.raw`
function push(t) { tok[++nt] = t }
function tokenize(s,   i, n, c, q, cur, has) {
  nt = 0; n = length(s); q = ""; cur = ""; has = 0
  for (i = 1; i <= n; i++) {
    c = substr(s, i, 1)
    if (q != "") {
      if (c == q) q = ""
      else if (c == BS && q == DQ && i < n) { i++; cur = cur substr(s, i, 1) }
      else cur = cur c
      continue
    }
    if (c == SQ || c == DQ) { q = c; has = 1; continue }
    if (c == BS && i < n) { i++; cur = cur substr(s, i, 1); has = 1; continue }
    if (c == "#" && !has) break
    if (c == " " || c == "\t") { if (has) push(cur); cur = ""; has = 0; continue }
    if (c == ";" || c == "&" || c == "|" || c == "(" || c == ")") {
      if (has) push(cur); cur = ""; has = 0; push(SEP); continue
    }
    cur = cur c; has = 1
  }
  if (has) push(cur)
}
function runs_prune(s,   i, j, start, base) {
  tokenize(s)
  if (nt == 0) return 0
  i = (substr(tok[1], 1, 1) == "@") ? 2 : 6
  start = 1
  for (; i <= nt; i++) {
    if (tok[i] == SEP) { start = 1; continue }
    if (!start) continue
    while (i <= nt && tok[i] ~ /^[A-Za-z_][A-Za-z0-9_]*=/) i++
    if (tok[i] == "sudo") i++
    if (i > nt || tok[i] == SEP) { start = 1; continue }
    start = 0
    base = tok[i]; sub(/.*\//, "", base)
    if (base != "docker") continue
    j = i + 1
    while (j < nt && tok[j] ~ /^-/) {
      if (tok[j] ~ /^(-[^-Hcl]*[Hcl]|--host|--context|--log-level|--config|--tlscacert|--tlscert|--tlskey)$/) j++
      j++
    }
    if (tok[j] ~ /^(builder|image|system|container|volume)$/ && tok[j + 1] == "prune") return 1
  }
  return 0
}
BEGIN { SQ = sprintf("%c", 39); DQ = "\""; BS = "\\"; SEP = "\001" }
{ if (!runs_prune($0)) print }
`;

/**
 * Runs on the machine; the cleanup script comes in on stdin. It puts the script in place and
 * leaves exactly one interval entry and one boot entry. On a fleet machine (`$3` = fleet) it
 * also drops every older cleanup route (the cron entries of `docker-prune.sh` and
 * `devd-prune.sh`, and their copies in `~/bin`) and every cron line that runs a docker prune.
 * On a personal machine it changes only the lines of `disk-cleanup.sh` and removes no file of `~/bin`.
 */
const INSTALL = `
set -e
dir="$HOME/.devd/bin"
mkdir -p "$dir"
tmp="$dir/.disk-cleanup.$$"
cat >"$tmp"
chmod 755 "$tmp"
mv "$tmp" "$dir/disk-cleanup.sh"
budget="$dir/../.disk-budget.$$"
(umask 077; printf '%s\\n' "$2" >"$budget")
mv "$budget" "$dir/../disk-budget.json"
if command -v crontab >/dev/null 2>&1; then
  old="$(crontab -l 2>/dev/null || true)"
  if [ "$3" = fleet ]; then
    rm -f "$HOME/bin/docker-prune.sh" "$HOME/bin/devd-prune.sh"
    kept="$(printf '%s\\n' "$old" | grep -v -E -e 'docker-prune\\.sh' -e 'devd-prune\\.sh' -e 'disk-cleanup\\.sh' | awk '${KEEP_NON_PRUNE_AWK}' || true)"
  else
    kept="$(printf '%s\\n' "$old" | grep -v -E -e 'disk-cleanup\\.sh' || true)"
  fi
  { [ -n "$kept" ] && printf '%s\\n' "$kept"; printf '%s\\n' "$1"; } | crontab -
else
  echo "no crontab on this machine" >&2
  exit 3
fi
`;

/** Installs the one cleanup script and its one schedule entry on `alias`; says what happened. */
export async function installCleanup(
  alias: string,
  transport: Transport,
  intervalHours = 1,
  disk?: CleanupDisk,
  gc?: CleanupGc,
  fleet = false,
): Promise<string> {
  const res = await transport.exec(
    alias,
    [
      "sh",
      "-c",
      INSTALL,
      "sh",
      cleanupCron(intervalHours, disk, gc, fleet),
      JSON.stringify(diskBudget(disk)),
      fleet ? "fleet" : "personal",
    ],
    {
      stdin: cleanupScript,
      timeoutMs: CLEANUP_INSTALL_TIMEOUT_MS,
    },
  );
  if (!res.ok) return `failed: ${res.error.kind}`;
  if (res.value.exitCode !== 0) {
    const why = res.value.stderr.trim().split("\n").pop() ?? "";
    return `failed: exit ${res.value.exitCode}${why === "" ? "" : ` (${why})`}`;
  }
  return "installed";
}
