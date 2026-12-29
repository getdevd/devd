/**
 * Cross-check a trial report against an evidence bundle: the bundle must be intact for the
 * expected machine, its `run` part must name the report's run id, the provenance must match the expected
 * hashes, the report `sessions` must be in the bundle's `session.json` ids, and the report must hold
 * a passing result. It reads two paths and never throws for a bad input.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type BundleResult, verifyBundle } from "./bundle.ts";

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  return Object.entries(value).find(([k]) => k === key)?.[1];
}

export type ExpectedHashes = {
  binary_sha256: string;
  installer_sha256: string;
  plugin_sha256: string;
};

const HASH_KEYS: (keyof ExpectedHashes)[] = ["binary_sha256", "installer_sha256", "plugin_sha256"];

export function verifyReportAgainstBundle(
  reportPath: string,
  bundleDir: string,
  expectedMachine: string,
  expected: ExpectedHashes,
  expectedRunId: string,
): BundleResult {
  const report = readJson(reportPath);
  const runId = field(report, "run_id");
  if (typeof runId !== "string") return { ok: false, reason: "bad report" };
  const bundle = verifyBundle(bundleDir, expectedMachine);
  if (!bundle.ok) return { ok: false, reason: `bundle invalid: ${bundle.reason}` };
  if (
    runId !== expectedRunId ||
    field(readJson(join(bundleDir, "run.json")), "run_id") !== expectedRunId
  ) {
    return { ok: false, reason: "run id mismatch" };
  }
  const provenance = field(report, "provenance");
  if (!HASH_KEYS.every((k) => field(provenance, k) === expected[k]))
    return { ok: false, reason: "provenance mismatch" };
  const sessions = field(report, "sessions");
  const ids = field(readJson(join(bundleDir, "session.json")), "ids");
  const listed = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === "string");
  if (
    !listed(sessions) ||
    sessions.length === 0 ||
    !listed(ids) ||
    !sessions.every((s) => ids.includes(s))
  )
    return { ok: false, reason: "session mismatch" };
  if (field(field(report, "result"), "pass") !== true)
    return { ok: false, reason: "report failed" };
  return { ok: true };
}
