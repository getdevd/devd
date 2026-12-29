/**
 * Runs when bun bundles the CLI (`bun build`, with or without `--compile`) and bakes its
 * result into the binary. The value is the time of the build, not of a later run.
 * `SOURCE_DATE_EPOCH` (seconds) fixes it, for a reproducible build.
 */
export function buildDate(): string {
  const epoch = process.env.SOURCE_DATE_EPOCH;
  const at =
    epoch !== undefined && /^\d+$/.test(epoch) ? new Date(Number(epoch) * 1000) : new Date();
  return at.toISOString().replace(/\.\d{3}Z$/, "Z");
}
