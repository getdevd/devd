/**
 * The Targets section of a parent card: parse each target line, and compare a measured value
 * with its limit. The reading of the metrics is the caller's: `evaluate` takes a reader.
 *
 * A target line:
 *   - <name> | metric: <metric id> | limit: at most <number> | window: <N>d
 * `limit:` takes `at most <n>`, `at least <n>` or `none` (a tracked line). A number may end in `%`.
 */

import { targetsSection } from "../core/card-sections.ts";

export type Limit = {
  readonly bound: "at most" | "at least";
  readonly n: number;
  readonly percent: boolean;
};

/** A line as read; a field that did not parse is null, and `unreadable` says what is wrong. */
export type TargetLine = {
  readonly name: string;
  readonly metric: string | null;
  /** "none": a tracked line. null: the field did not parse. */
  readonly limit: Limit | "none" | null;
  readonly window_days: number | null;
  readonly unreadable: string | null;
};

type Status = "met" | "not met" | "tracked" | "unmeasurable";

/** What a metric reader answers for a metric and a window. */
export type Reading =
  | { readonly kind: "value"; readonly value: number; readonly unit: "count" | "percent" }
  | { readonly kind: "unmeasurable"; readonly reason: string }
  /** The line itself is wrong for this metric, such as a window the metric does not have. */
  | { readonly kind: "unreadable"; readonly reason: string };

export type TargetResult = {
  readonly name: string;
  readonly metric: string | null;
  readonly value: number | null;
  readonly limit: Limit | "none" | null;
  readonly window_days: number | null;
  readonly status: Status;
  readonly reason: string | null;
  /** The printed line. */
  readonly text: string;
  /** True for a line that has a limit and is not met, whatever the cause. */
  readonly failing: boolean;
  readonly has_limit: boolean;
};

const CANNOT_READ = "cannot read the target line: ";

/** The text after `key:` in a field, or null when the field is not that key. */
function fieldOf(part: string, key: string): string | null {
  const m = new RegExp(`^${key}:(.*)$`, "s").exec(part);
  return m?.[1] === undefined ? null : m[1].trim();
}

type Field<T> =
  | { readonly value: T; readonly problem: null }
  | { readonly value: null; readonly problem: string };
const good = <T>(value: T): Field<T> => ({ value, problem: null });
const bad = (problem: string): Field<never> => ({ value: null, problem });

function parseLimit(text: string | null): Field<Limit | "none"> {
  if (text === null) return bad("limit: is missing");
  if (text === "none") return good("none");
  const m = /^(at most|at least) (\d+(?:\.\d+)?)(%?)$/.exec(text);
  if (m?.[1] === undefined || m[2] === undefined)
    return bad(`limit "${text}" is not "at most <number>", "at least <number>" or "none"`);
  return good({
    bound: m[1] === "at most" ? "at most" : "at least",
    n: Number(m[2]),
    percent: m[3] === "%",
  });
}

function parseWindow(text: string | null): Field<number> {
  if (text === null) return bad("window: is missing");
  const m = /^(\d+)d$/.exec(text);
  if (m?.[1] === undefined || Number(m[1]) < 1)
    return bad(`window "${text}" is not a whole number of days like 7d`);
  return good(Number(m[1]));
}

/** One bullet of the section as a target line. */
function parseLine(bullet: string): TargetLine {
  const [head = "", ...fields] = bullet.split("|").map((p) => p.trim());
  const find = (key: string): string | null => {
    for (const f of fields) {
      const v = fieldOf(f, key);
      if (v !== null) return v;
    }
    return null;
  };
  const metricText = find("metric");
  const metric = metricText === null || metricText === "" ? null : metricText;
  const limit = parseLimit(find("limit"));
  const window = parseWindow(find("window"));
  const problems = [
    ...(metric === null ? ["metric: is missing or empty"] : []),
    ...(limit.problem === null ? [] : [limit.problem]),
    ...(window.problem === null ? [] : [window.problem]),
    ...(head === "" ? ["the line has no name"] : []),
  ];
  return {
    name: head === "" ? bullet.trim() : head,
    metric,
    limit: limit.value,
    window_days: window.value,
    unreadable: problems.length === 0 ? null : problems.join("; "),
  };
}

/**
 * The target lines of the card's Targets section: each bullet (`-` or `*`) that holds a `|`.
 * Prose, and a bullet with no `|`, is not a target line.
 */
export function parseTargets(description: string): TargetLine[] {
  return targetsSection(description).flatMap((text) => {
    const m = /^\s*[-*]\s+(.*)$/.exec(text);
    return m?.[1]?.includes("|") === true ? [parseLine(m[1])] : [];
  });
}

export const limitText = (l: Limit): string => `${l.bound} ${l.n}${l.percent ? "%" : ""}`;

/** A value as printed: a percent to one decimal. The comparison uses the unrounded value. */
const valueText = (v: number, unit: "count" | "percent"): string =>
  unit === "percent" ? `${Math.round(v * 10) / 10}%` : String(v);

/** A line that cannot be computed. `failing` is true when it has a limit, or may have had one. */
function unmeasurable(line: TargetLine, reason: string): TargetResult {
  const hasLimit = typeof line.limit === "object" && line.limit !== null;
  return {
    name: line.name,
    metric: line.metric,
    limit: line.limit,
    window_days: line.window_days,
    value: null,
    status: "unmeasurable",
    reason,
    text: `${line.name}: unmeasurable (${reason})${tail(line)}`,
    failing: hasLimit || line.limit === null,
    has_limit: hasLimit,
  };
}

/** A line that cannot be read: it never counts as tracked, and it prints no limit or window. */
function unreadable(line: TargetLine, why: string): TargetResult {
  const reason = `${CANNOT_READ}${why}`;
  return {
    ...unmeasurable(line, reason),
    text: `${line.name}: unmeasurable (${reason})`,
    failing: true,
  };
}

/** The comparison of a value with a limit, or the unreadable result when the units differ. */
function compare(
  line: TargetLine,
  limit: Limit,
  value: number,
  unit: "count" | "percent",
): TargetResult {
  if (limit.percent !== (unit === "percent"))
    return unreadable(
      line,
      `limit ${limitText(limit)} is a ${limit.percent ? "percent" : "count"} but ${line.metric} is a ${unit === "percent" ? "percent" : "count"}`,
    );
  const met = limit.bound === "at most" ? value <= limit.n : value >= limit.n;
  return {
    name: line.name,
    metric: line.metric,
    limit,
    window_days: line.window_days,
    value,
    status: met ? "met" : "not met",
    reason: null,
    text: `${line.name}: ${valueText(value, unit)}, limit ${limitText(limit)}, window ${line.window_days}d, ${met ? "met" : "not met"}`,
    failing: !met,
    has_limit: true,
  };
}

/** Computes one line: reads its metric, then compares. `read` gives undefined for an unknown metric. */
export function evaluate(
  line: TargetLine,
  read: (metric: string, days: number) => Reading | undefined,
): TargetResult {
  if (line.unreadable !== null) return unreadable(line, line.unreadable);
  const { metric, window_days: days, limit } = line;
  if (metric === null || days === null || limit === null)
    throw new Error("a readable line has a metric, a limit and a window");
  const reading = read(metric, days);
  if (reading === undefined) return unmeasurable(line, `no metric named ${metric}`);
  if (reading.kind === "unreadable") return unreadable(line, reading.reason);
  if (reading.kind === "unmeasurable") return unmeasurable(line, reading.reason);
  if (limit !== "none") return compare(line, limit, reading.value, reading.unit);
  return {
    name: line.name,
    metric,
    limit,
    window_days: days,
    value: reading.value,
    status: "tracked",
    reason: null,
    text: `${line.name}: ${valueText(reading.value, reading.unit)}, no limit, window ${days}d, tracked`,
    failing: false,
    has_limit: false,
  };
}

/** The end of an unmeasurable line: the limit and the window, when they parsed. */
function tail(line: TargetLine): string {
  const limit =
    line.limit === "none"
      ? "no limit"
      : line.limit === null
        ? null
        : `limit ${limitText(line.limit)}`;
  return `${limit === null ? "" : `, ${limit}`}${line.window_days === null ? "" : `, window ${line.window_days}d`}`;
}

/** The exit code rule: at least one line with a limit, and no line that fails. */
export function allMet(results: readonly TargetResult[]): boolean {
  return results.some((r) => r.has_limit) && !results.some((r) => r.failing);
}
