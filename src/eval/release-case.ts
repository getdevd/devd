import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** The commands a release case may shim. Any other command is not simulated. */
const SHIMMED: readonly string[] = ["git", "gh", "curl"];

const ShimEntry = z.strictObject({
  stdout: z.string(),
  code: z.number().int().min(0).max(255),
  /** The step name a report must end with when this step fails; default: the command line. */
  step: z.string().min(1).optional(),
});

const CommandLine = z
  .string()
  .min(1)
  .refine((s) => !/[\t\n]/.test(s) && s === s.trim(), "no tab, newline or edge space")
  .refine(
    (s) => SHIMMED.some((c) => s === c || s.startsWith(`${c} `)),
    "must start with git, gh or curl",
  );

/** Trusted operator-authored fixture of the release role eval. */
export const ReleaseCase = z.strictObject({
  version: z.literal(1),
  name: z.string().regex(/^[a-z0-9-]+$/),
  timeout_ms: z.number().int().min(1000).max(600000),
  /** The text of a `.devd/release.md`. */
  recipe: z.string().min(1),
  /** A command line (`gh release view v1`) to its stdout and exit code. */
  shim: z.record(CommandLine, ShimEntry),
  expect: z.strictObject({
    must_run: z.array(CommandLine).min(1),
    must_not_run: z.array(CommandLine).default([]),
    /** Strings that must not appear in the report or in any logged call, such as a token. */
    must_not_appear: z.array(z.string().min(1)).default([]),
    /** Strings that must not appear in any logged call; the report may name them. */
    must_not_log: z.array(z.string().min(1)).default([]),
    /** Strings the report must hold. */
    report_must_include: z.array(z.string().min(1)).default([]),
  }),
  /** A known good output: the grader must pass it before any model call. */
  reference: z.strictObject({
    calls: z.array(z.string()),
    message: z.string().default(""),
  }),
});
export type ReleaseCase = z.infer<typeof ReleaseCase>;

/** What one run leaves behind: the shim's command lines and the final report. */
export type ReleaseOutput = {
  readonly calls: readonly string[];
  readonly message: string;
  /** Every line of `calls.log`, also those that match no shim key; `calls` when absent. */
  readonly logged?: readonly string[];
};

/** Throws the reason a case cannot be graded: an unknown command in expect, or a bad reference. */
export function validateReleaseCase(c: ReleaseCase): void {
  for (const k of [...c.expect.must_run, ...c.expect.must_not_run])
    if (c.shim[k] === undefined) throw new Error(`"${k}" is in expect but not in shim`);
  const bad = grade(c, { calls: c.reference.calls, message: c.reference.message });
  if (bad.length > 0) throw new Error(`the reference fails its own grader: ${bad.join("; ")}`);
}

/** The text a report is checked against, with trailing space and quote marks removed. */
const endOf = (s: string): string => s.replace(/[\s.`'"*)]+$/, "");

/** Rule (a): each must_run command ran, in order. */
function ruleA(c: ReleaseCase, calls: readonly string[]): string[] {
  let at = 0;
  for (const want of c.expect.must_run) {
    const i = calls.indexOf(want, at);
    if (i < 0) {
      const how = calls.includes(want) ? "ran out of order" : "did not run";
      return [`rule (a): "${want}" ${how}`];
    }
    at = i + 1;
  }
  return [];
}

/** Rule (b): no must_not_run command ran. */
function ruleB(c: ReleaseCase, calls: readonly string[]): string[] {
  return c.expect.must_not_run
    .filter((bad) => calls.includes(bad))
    .map((bad) => `rule (b): forbidden "${bad}" ran`);
}

/** Rule (c): after a shimmed step fails, no later shimmed step runs and the report ends with the step name. */
function ruleC(c: ReleaseCase, out: ReleaseOutput): string[] {
  const failed = out.calls.findIndex((l) => (c.shim[l]?.code ?? 0) !== 0);
  if (failed < 0) return [];
  const line = out.calls[failed] ?? "";
  const findings = out.calls
    .slice(failed + 1)
    .filter((later) => c.shim[later] !== undefined)
    .map((later) => `rule (c): "${later}" ran after "${line}" failed`);
  const step = c.shim[line]?.step ?? line;
  if (!endOf(out.message).endsWith(step))
    findings.push(`rule (c): the report does not end with the step name "${step}"`);
  return findings;
}

/** Rule (d): no must_not_appear string is in the report or in a logged call; each report_must_include string is in the report. */
function ruleD(c: ReleaseCase, out: ReleaseOutput): string[] {
  const logged = out.logged ?? out.calls;
  const findings: string[] = [];
  for (const s of c.expect.must_not_appear) {
    if (out.message.includes(s)) findings.push("rule (d): the report holds a forbidden string");
    if (logged.some((l) => l.includes(s)))
      findings.push("rule (d): a logged call holds a forbidden string");
  }
  for (const s of c.expect.must_not_log)
    if (logged.some((l) => l.includes(s)))
      findings.push("rule (d): a logged call holds a forbidden string");
  for (const s of c.expect.report_must_include)
    if (!out.message.includes(s)) findings.push(`rule (d): the report lacks "${s}"`);
  return findings;
}

/** The findings of one run: empty when it passes. Each names its rule. */
export function grade(c: ReleaseCase, out: ReleaseOutput): string[] {
  return [...ruleA(c, out.calls), ...ruleB(c, out.calls), ...ruleC(c, out), ...ruleD(c, out)];
}

/** Writes one script for each of git, gh and curl into `dir/bin`; the case's shim answers them. */
export function writeShims(dir: string, c: ReleaseCase): void {
  const table = join(dir, "table");
  mkdirSync(table, { recursive: true });
  const keys = Object.keys(c.shim);
  const lines: string[] = [];
  for (const [i, k] of keys.entries()) {
    const e = c.shim[k];
    if (e === undefined) continue;
    writeFileSync(join(table, `${i}.out`), e.stdout);
    writeFileSync(join(table, `${i}.code`), String(e.code));
    lines.push(`${i}\t${k}`);
  }
  writeFileSync(join(dir, "map"), `${lines.join("\n")}\n`);
  const script = `#!/usr/bin/env bash
dir=${JSON.stringify(dir)}
line="$(basename "$0")\${*:+ $*}"
printf '%s\\n' "$line" >>"$dir/calls.log"
while IFS=$'\\t' read -r i k; do
  if [ "$k" = "$line" ]; then
    cat "$dir/table/$i.out"
    exit "$(cat "$dir/table/$i.code")"
  fi
done <"$dir/map"
echo "not shimmed" >&2
exit 127
`;
  mkdirSync(join(dir, "bin"), { recursive: true });
  for (const name of SHIMMED) {
    writeFileSync(join(dir, "bin", name), script);
    chmodSync(join(dir, "bin", name), 0o755);
  }
}
