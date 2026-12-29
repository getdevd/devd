import { isCapabilityName, PROJECT_CAPABILITIES, TOOL_NAME } from "../core/capability-names.ts";
import { BROWSER_PROBE } from "../sessions/claude/sandbox.ts";

/** The event that holds what one machine has: the newest one of a machine is its answer. */
export const CAPABILITY_EVENT = "machine.capabilities";
/** The event that records when the checks of a machine last ran (the result may not have changed). */
export const CAPABILITY_RUN_EVENT = "machine.capabilities-run";
/** How long a result of a machine stands before the tick checks it again. */
export const CAPABILITY_RECHECK_MS = 60 * 60_000;

/** What a check found: the machine has it, lacks it, or the check could not run. */
export type CapValue = "true" | "false" | "unknown";

/** The program a `tool-<name>` capability names. */
const programOf = (name: string): string => name.slice("tool-".length);

/** The shell command that exits 0 on a machine that has the machine-wide capability `name`. */
export function machineCheckCommand(name: string, extra: Readonly<Record<string, string>>): string {
  if (name === "browser") return BROWSER_PROBE;
  if (TOOL_NAME.test(name)) return `command -v -- '${programOf(name)}' >/dev/null 2>&1`;
  return extra[name] ?? "false";
}

/** The shell command for the machine half of a capability that depends on the project. */
export function projectCheckCommand(name: string, keyEnv: string | null): string {
  const home = ['"', "$", "{DEVD_HOME:-$HOME/.devd}", '"'].join("");
  if (name === "staging-signin") return `grep -q '"staging_signin"' ${home}/config.json`;
  // The key is set in the process environment, or in the env file that devd loads for sessions.
  if (keyEnv === null) return "true";
  return `test -n "\${${keyEnv}:-}" || grep -Eq '^(export )?${keyEnv}=.+' ${home}/env`;
}

/** What one machine's event holds. */
export type CapabilityRecord = {
  readonly values: Readonly<Record<string, CapValue>>;
  readonly projects: Readonly<Record<string, Readonly<Record<string, CapValue>>>>;
};

const isValue = (v: unknown): v is CapValue => v === "true" || v === "false" || v === "unknown";

/** The valid answers of a stored map; anything else is dropped. */
function valuesIn(raw: unknown): Record<string, CapValue> {
  const out: Record<string, CapValue> = {};
  if (raw === null || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) if (isValue(v)) out[k] = v;
  return out;
}

/** Reads a stored event's data; a malformed field is dropped. */
export function recordOf(data: Readonly<Record<string, unknown>>): CapabilityRecord {
  const projects: Record<string, Record<string, CapValue>> = {};
  const per = data.projects;
  if (per !== null && typeof per === "object")
    for (const [p, set] of Object.entries(per)) projects[p] = valuesIn(set);
  return { values: valuesIn(data.values), projects };
}

/** What the record says of `name` for `project`; a name that was never checked is `unknown`. */
export function capabilityValue(
  record: CapabilityRecord | null,
  project: string,
  name: string,
): CapValue {
  if (record === null) return "unknown";
  const found = PROJECT_CAPABILITIES.includes(name)
    ? record.projects[project]?.[name]
    : record.values[name];
  return found ?? "unknown";
}

/** The names a criterion asks of a machine: its table names in `tools` (spec review checks the rest). */
export function capabilityNamesOf(
  tools: readonly string[],
  extra: readonly string[] = [],
): string[] {
  return [...new Set(tools.filter((w) => isCapabilityName(w, extra)))];
}

/** True when two records give the same answers. */
export function sameRecord(a: CapabilityRecord, b: CapabilityRecord): boolean {
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

function sorted(r: CapabilityRecord): unknown {
  const keys = (o: Readonly<Record<string, unknown>>) => Object.keys(o).sort();
  return [
    keys(r.values).map((k) => [k, r.values[k]]),
    keys(r.projects).map((p) => [p, keys(r.projects[p] ?? {}).map((k) => [k, r.projects[p]?.[k]])]),
  ];
}
