import { posix } from "node:path";
import { z } from "zod";
import { RepoPath } from "./config.ts";

/**
 * The JUnit report that a repo's test command writes into the tree (`test_report` of the repo
 * config). devd asks for that file, so the status checks of a worktree do not count it as a
 * change when it is untracked.
 */
const ReportKey = z.object({ test_report: RepoPath });

/** The `test_report` that a repo config's text names; undefined when it names none or does not parse. */
export function testReportOf(text: string | null): string | undefined {
  if (text === null) return undefined;
  try {
    const parsed = ReportKey.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.test_report : undefined;
  } catch {
    return undefined;
  }
}

/** The escapes of a C string literal that git uses in a quoted path, other than octal bytes. */
const ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** A path as git prints it in `git status --porcelain`: quoted as a C string when it holds odd bytes. */
function unquoted(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path;
  const bytes: number[] = [];
  for (const m of path.slice(1, -1).matchAll(/\\([0-7]{3}|.)|[^\\]+/gsu)) {
    const code = m[1];
    if (code === undefined) bytes.push(...new TextEncoder().encode(m[0]));
    else if (code.length === 3) bytes.push(Number.parseInt(code, 8));
    else bytes.push(ESCAPES[code] ?? code.charCodeAt(0));
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

/**
 * True when a `git status --porcelain` line is the untracked file at `report`, the configured
 * test report. The paths compare as repo-relative paths: `./reports/junit.xml` is
 * `reports/junit.xml`. A tracked change to that path is not this line.
 */
export function isReportLine(line: string, report: string | undefined): boolean {
  if (report === undefined || !line.startsWith("?? ")) return false;
  return posix.normalize(unquoted(line.slice(3))) === posix.normalize(report);
}
