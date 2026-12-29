export type CompressOptions = {
  /** Seconds the job waits before it starts. */
  readonly delaySeconds: number;
  /** When true, `gzip -t` must accept the new file before it gets its final name. */
  readonly verify: boolean;
};

/** The shell script of one job; the file is its first argument. */
function compressScript(opts: CompressOptions): string {
  // The job ends at once when the file is gone (pruned) or another job holds the flock of
  // `<file>.gzlock`; the kernel drops that lock when its job dies, so no take-over rule is
  // needed. Each job writes a temporary file of its own name and puts it in place with one
  // `mv`, so two jobs never mix their output.
  const check = opts.verify ? ' && gzip -t "$tmp"' : "";
  return [
    `sleep ${Math.max(0, Math.floor(opts.delaySeconds))}; [ -f "$1" ] || exit 0`,
    'if command -v flock >/dev/null 2>&1; then exec 9>"$1.gzlock"; flock -n 9 || exit 0; fi',
    '[ -f "$1" ] || { rm -f -- "$1.gzlock"; exit 0; }',
    'find "$(dirname "$1")" -maxdepth 1 -name "$(basename "$1").gz.*.tmp" -mmin +10 -delete 2>/dev/null',
    'tmp="$1.gz.$$.tmp"',
    `nice gzip -c "$1" > "$tmp"${check} && mv "$tmp" "$1.gz" && rm -f -- "$1"`,
    'rm -f -- "$tmp" "$1.gzlock"',
  ].join("\n");
}

/** Starts a detached process. The default is `Bun.spawn`; a test passes a recorder. */
export type SpawnJob = (cmd: string[], opts: { env: Record<string, string> }) => { unref(): void };

const spawnDetached: SpawnJob = (cmd, o) =>
  Bun.spawn(cmd, {
    env: o.env,
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });

/** One detached `nice gzip`; the caller does not wait. */
export function compressLater(
  file: string,
  opts: CompressOptions,
  spawn: SpawnJob = spawnDetached,
): void {
  const script = compressScript(opts);
  // The job belongs to the caller's systemd unit and dies with it. A later pass finishes the
  // file, so a killed job costs time, not the file.
  try {
    const child = spawn(["sh", "-c", script, "sh", file], {
      env: { PATH: process.env.PATH ?? "" },
    });
    child.unref();
  } catch {
    // The plain file stays; the next pass tries again.
  }
}
