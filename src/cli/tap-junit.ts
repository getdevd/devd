import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { systemClock } from "../core/clock.ts";
import { MemoryLogger } from "../core/log.ts";
import { describeRunError, run } from "../core/run.ts";
import { type CliDeps, EXIT_FAIL, EXIT_OK, EXIT_USAGE } from "./deps.ts";

const USAGE = `usage: devd tap-junit --out <file> -- <command> [args...]

Runs the command, prints its "not ok" lines, reads TAP from its stdout and writes a JUnit report to <file>. Exits
non-zero when the command exits non-zero, a line is "not ok", or the TAP plan is missing.
`;

type Case = { name: string; outcome: "passed" | "failed" | "skipped" };

const TEST_FILE = /\.[cm]?[jt]sx?$/;

/** The stem of the one test file among the command arguments, or null when there is none or several. */
function stemOf(args: readonly string[]): string | null {
  const files = args.filter((a) => !a.startsWith("-") && TEST_FILE.test(a));
  const file = files.length === 1 ? files[0] : undefined;
  return file === undefined ? null : (file.split("/").pop() ?? "").replace(TEST_FILE, "");
}

/** `<stem> › <title>`: a name that already starts with the stem prefix is kept. */
function stemmed(name: string, stem: string | null): string {
  return stem === null || name.startsWith(`${stem} › `) ? name : `${stem} › ${name}`;
}

/** The test cases and the plan line of a TAP stream. */
function parseTap(text: string, stem: string | null): { cases: Case[]; planned: boolean } {
  const cases: Case[] = [];
  let planned = false;
  for (const line of text.split("\n")) {
    if (/^1\.\.\d+/.test(line)) planned = true;
    const m = /^(not )?ok\b\s*\d*\s*-?\s*(.*)$/.exec(line);
    if (m === null) continue;
    const directive = /\s+#\s*(skip|todo)\b.*$/i.test(m[2] ?? "");
    const name = (m[2] ?? "").replace(/\s+#\s*(skip|todo)\b.*$/i, "").trim();
    // A `not ok` line always fails, whatever its directive; only `ok # SKIP` is skipped.
    const outcome = m[1] !== undefined ? "failed" : directive ? "skipped" : "passed";
    cases.push({ name: name === "" ? `test ${cases.length + 1}` : stemmed(name, stem), outcome });
  }
  return { cases, planned };
}

const esc = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** The JUnit report of the cases, with one `<error>` when `error` is set. */
function junitOf(cases: readonly Case[], error: string | null): string {
  const body = cases.map((c) => {
    const inner =
      c.outcome === "failed"
        ? `<failure message="not ok"/>`
        : c.outcome === "skipped"
          ? "<skipped/>"
          : "";
    return `<testcase name="${esc(c.name)}">${inner}</testcase>`;
  });
  const failures = cases.filter((c) => c.outcome === "failed").length;
  const skipped = cases.filter((c) => c.outcome === "skipped").length;
  const errors = error === null ? 0 : 1;
  if (error !== null) body.push(`<error message="${esc(error)}"/>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="ava" tests="${cases.length}" failures="${failures}" errors="${errors}" skipped="${skipped}">${body.join("")}</testsuite></testsuites>\n`;
}

/** The one report error: a missing plan, or a failed command with no failed test to show it. */
function errorOf(planned: boolean, code: number, failed: boolean): string | null {
  if (!planned) return "the TAP stream has no plan";
  return code !== 0 && !failed ? `the command exited ${code}` : null;
}

const TIMEOUT_MS = 30 * 60 * 1000;
const MAX_OUTPUT = 256 * 1024 * 1024;

/** `devd tap-junit --out <file> -- <command...>`. */
export async function tapJunitCommand(args: readonly string[], deps: CliDeps): Promise<number> {
  const dash = args.indexOf("--");
  const head = dash === -1 ? args : args.slice(0, dash);
  const [cmd, ...rest] = dash === -1 ? [] : args.slice(dash + 1);
  const out = head.length === 2 && head[0] === "--out" ? head[1] : undefined;
  if (out === undefined || out === "" || cmd === undefined) {
    deps.err(`devd tap-junit: need --out <file> and a command after --\n${USAGE}`);
    return EXIT_USAGE;
  }
  const res = await (deps.exec ?? run)(
    {
      cmd,
      args: rest,
      purpose: "tap-junit: the test command",
      timeoutMs: TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT,
    },
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  if (!res.ok) {
    deps.err(`devd tap-junit: ${describeRunError(res.error)}\n`);
    return EXIT_FAIL;
  }
  const { stdout, stderr, exitCode } = res.value;
  const notOk = stdout.split("\n").filter((l) => l.startsWith("not ok"));
  deps.out(notOk.length === 0 ? "" : `${notOk.join("\n")}\n`);
  deps.err(stderr);
  const code = exitCode ?? 1;
  const { cases, planned } = parseTap(stdout, stemOf(rest));
  const failed = cases.some((c) => c.outcome === "failed");
  const error = errorOf(planned, code, failed);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, junitOf(cases, error));
  if (error !== null) deps.err(`devd tap-junit: ${error}\n`);
  if (code !== 0) return code;
  return error !== null || failed ? EXIT_FAIL : EXIT_OK;
}
