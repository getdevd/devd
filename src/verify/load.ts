import { readFileSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../core/result.ts";

/** Where the test command writes its load figures, relative to the worktree root. */
export const LOAD_FILE = join(".devd", "test-load.tsv");

/** The variable that tells the test command where to write them. */
export const LOAD_ENV = "DEVD_TEST_LOAD_FILE";

/** The variable that carries the cap on concurrent tests to the test command. */
export const JOBS_ENV = "DEVD_TEST_RUN_JOBS";

/** The variable that sets how many integration files the test command runs at once. */
export const FILE_JOBS_ENV = "DEVD_TEST_RUN_FILE_JOBS";

/** The variable that names the verify process, the root of the tree whose CPU is its own. */
export const PID_ENV = "DEVD_VERIFY_PID";

/** What the test command measured: key to value, all text. */
export type GateLoad = Readonly<Record<string, string>>;

/** The `key<TAB>value` lines of the file. Null when it is absent or holds none. */
export function readLoad(path: string): GateLoad | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab > 0) out[line.slice(0, tab)] = line.slice(tab + 1).trim();
  }
  return Object.keys(out).length === 0 ? null : out;
}

/** The slowest integration files of the run: the `file=seconds` pairs of `load.slowest`. */
export function slowestOf(load: GateLoad | null): { file: string; seconds: number }[] {
  const out: { file: string; seconds: number }[] = [];
  for (const pair of (load?.slowest ?? "").split(",")) {
    const eq = pair.lastIndexOf("=");
    const file = pair.slice(0, Math.max(eq, 0));
    const seconds = pair.slice(eq + 1);
    if (eq <= 0 || file === "" || !/^[0-9]+(\.[0-9]+)?$/.test(seconds)) continue;
    out.push({ file, seconds: Number(seconds) });
    if (out.length === 5) break;
  }
  return out;
}

/** A setting that is set and not valid: its name and the text that was given. */
export type SettingError = { readonly setting: string; readonly value: string };

/**
 * The cap on concurrent tests: `DEVD_TEST_RUN_JOBS` in the environment, else the config's
 * `verify.test_jobs`, else null (the runner's own default). An empty variable is unset.
 * A valid value is a positive integer.
 */
export function resolveTestJobs(
  env: Readonly<Record<string, string>>,
  configured: number | undefined,
): Result<number | null, SettingError> {
  const raw = env[JOBS_ENV];
  if (raw === undefined || raw === "") return ok(configured ?? null);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    return err({ setting: JOBS_ENV, value: raw });
  }
  return ok(Number(raw));
}

/**
 * `DEVD_TEST_RUN_FILE_JOBS` in the environment: the count to pass on, or null when it is
 * unset or empty. A valid value is a positive integer.
 */
export function resolveFileJobs(
  env: Readonly<Record<string, string>>,
): Result<number | null, SettingError> {
  const raw = env[FILE_JOBS_ENV];
  if (raw === undefined || raw === "") return ok(null);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    return err({ setting: FILE_JOBS_ENV, value: raw });
  }
  return ok(Number(raw));
}

export function describeSetting(e: SettingError): string {
  return `${e.setting} must be a positive integer, got "${e.value}"`;
}

/** The avg10 figure of a CPU pressure line, or the text as it is ("unavailable"). */
function shortPressure(text: string): string {
  const m = /avg10=([0-9.]+)/.exec(text);
  return m?.[1] === undefined ? text : `avg10 ${m[1]}`;
}

/** One line for a person: the load, the cores the tree used, the cap. */
export function describeLoad(load: GateLoad | null, jobs: number | null): string {
  if (load === null) return `load not reported; cap ${jobs ?? "unset"}`;
  const cap = `cap ${jobs ?? load.cap ?? "unset"}`;
  const g = (k: string) => load[k] ?? "unavailable";
  const foreign =
    load.rule === "load-average rule"
      ? "load-average rule"
      : `foreign busy cores ${g("foreign_admission")} at admission, ${g("foreign_test")} in the test phase`;
  return (
    `load average ${g("load_start")} at test start, ${g("load_end")} at finish; ` +
    `own tree ${g("own_load")} cores; ${foreign} on ${g("cores")} cores; ` +
    `cpu pressure ${shortPressure(g("pressure_start"))} at start, ${shortPressure(g("pressure_end"))} at finish; ${cap}`
  );
}
