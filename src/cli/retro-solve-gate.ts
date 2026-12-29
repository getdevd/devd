import { posix } from "node:path";

/** The files of `src/metrics/`: a change that names one edits how a measure is counted. */
export const METRIC_FILES: readonly string[] = [
  "blockers.ts",
  "contributions.ts",
  "cost.ts",
  "fleet.ts",
  "gap-measures.ts",
  "models.ts",
  "new-model.ts",
  "open-stuck.ts",
  "patterns.ts",
  "prices.ts",
  "provider.ts",
  "report.ts",
  "retro-measures.ts",
  "slow-loop.ts",
  "spend-read.ts",
  "spend.ts",
  "stuck.ts",
  "targets.ts",
  "time.ts",
  "timeline.ts",
  "top.ts",
  "usage-source.ts",
  "usage.ts",
];

const METRICS_DIR = "src/metrics";
const MIN_FAULT_WORDS = 6;
const THRESHOLDS_WORD = /(?<![A-Za-z0-9_])thresholds(?![A-Za-z0-9_])/i;

/** The path-like tokens of a text: maximal runs of letters, digits `_`, `.`, `-` and `/`. */
function pathTokens(text: string): string[] {
  return (text.match(/[A-Za-z0-9_.\-/]+/g) ?? []).map((t) => posix.normalize(t));
}

/** True when the `change` text names a measure file, `src/metrics`, or a threshold. */
function changesMeasure(change: string): boolean {
  if (THRESHOLDS_WORD.test(change) || change.includes("SLOW_LOOP_THRESHOLDS")) return true;
  return pathTokens(change).some(
    (t) =>
      t === METRICS_DIR ||
      t.startsWith(`${METRICS_DIR}/`) ||
      // A bare file name may end a sentence: "edit top.ts."
      (!t.includes("/") && METRIC_FILES.includes(t.replace(/\.+$/, ""))),
  );
}

/** True when one line of `measuring_fault` is `<shape id>: <at least 6 words>`. */
function hasFaultLine(fault: string, shapes: readonly string[]): boolean {
  return fault.split("\n").some((line) => {
    const at = line.indexOf(":");
    if (at < 0) return false;
    const id = line.slice(0, at).trim();
    const words = line
      .slice(at + 1)
      .trim()
      .split(/\s+/)
      .filter((w) => w !== "");
    return shapes.includes(id) && words.length >= MIN_FAULT_WORDS;
  });
}

/**
 * The finding text that refuses a result, or null when the result may go to the reviewer.
 * A result that edits how a measure is counted passes only with a `measuring_fault` line that
 * names a record of the finding and says what is wrong in it.
 */
export function measureGate(
  finding: { readonly shapes: readonly string[] },
  result: { readonly change: string; readonly measuring_fault?: string | undefined },
): string | null {
  if (!changesMeasure(result.change)) return null;
  if (result.measuring_fault !== undefined && hasFaultLine(result.measuring_fault, finding.shapes))
    return null;
  return `the change edits how the measure is counted (it names a file of src/metrics or a threshold). The solver must propose a change that lowers what the measure counts. If the count is wrong, supply measuring_fault: one line "<shape id>: <what is wrong in that record>" for a shape of the finding (${finding.shapes.join(", ")}), at least ${MIN_FAULT_WORDS} words after the colon.`;
}
