/**
 * Command-line entry for the report cross-check:
 * `live-check.ts <report> --bundle <dir> --machine <name> --run-id <id>`
 * with `--binary-sha256`, `--installer-sha256` and `--plugin-sha256`; all are required.
 * It prints `ok` and exits 0 when the bundle backs the report, prints `fail: <reason>` and
 * exits 1 when it does not, and prints a `usage:` line and exits 2 for a bad command line.
 */
import { parseArgs } from "node:util";
import { verifyReportAgainstBundle } from "./crosscheck.ts";

const USAGE =
  "usage: live-check.ts <report> --bundle <dir> --machine <name> --run-id <id> --binary-sha256 <h> --installer-sha256 <h> --plugin-sha256 <h>";

const OPTIONS: Record<string, { type: "string" }> = {
  bundle: { type: "string" },
  machine: { type: "string" },
  "run-id": { type: "string" },
  "binary-sha256": { type: "string" },
  "installer-sha256": { type: "string" },
  "plugin-sha256": { type: "string" },
};

export function liveCheck(argv: string[], out: (s: string) => void): number {
  let parsed: ReturnType<
    typeof parseArgs<{
      options: typeof OPTIONS;
      allowPositionals: true;
    }>
  >;
  try {
    parsed = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: true,
    });
  } catch {
    out(USAGE);
    return 2;
  }
  const { bundle, machine } = parsed.values;
  const [report, ...rest] = parsed.positionals;
  const runId = parsed.values["run-id"];
  const b = parsed.values["binary-sha256"];
  const i = parsed.values["installer-sha256"];
  const p = parsed.values["plugin-sha256"];
  if (report === undefined || rest.length > 0 || !bundle || !machine || !runId || !b || !i || !p) {
    out(USAGE);
    return 2;
  }
  const expected = { binary_sha256: b, installer_sha256: i, plugin_sha256: p };
  const result = verifyReportAgainstBundle(report, bundle, machine, expected, runId);
  if (result.ok) {
    out("ok");
    return 0;
  }
  out(`fail: ${result.reason}`);
  return 1;
}

if (import.meta.main) {
  process.exit(liveCheck(process.argv.slice(2), (s) => console.log(s)));
}
