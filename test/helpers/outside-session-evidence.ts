import { readFileSync } from "node:fs";
import { z } from "zod";

/** Validates retained review and gate metadata; it cannot authenticate those records. */
export function validEvidence(value: unknown): boolean {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  if (!parsed.success) return false;
  const r = parsed.data;
  return (
    r.review === "PASS" &&
    r.gate === "PASS" &&
    typeof r.reviewedCommit === "string" &&
    r.reviewedCommit.trim() !== "" &&
    r.reviewedCommit === r.gatedCommit &&
    typeof r.gateCommand === "string" &&
    r.gateCommand.trim() !== "" &&
    typeof r.elapsedSeconds === "number" &&
    Number.isFinite(r.elapsedSeconds) &&
    r.elapsedSeconds >= 0 &&
    r.elapsedSeconds <= 600
  );
}

if (import.meta.main) {
  try {
    const path = process.argv[2];
    if (path === undefined || !validEvidence(JSON.parse(readFileSync(path, "utf8")))) {
      throw new Error("invalid evidence");
    }
    process.stdout.write("PASS\n");
  } catch {
    process.stderr.write("invalid review or gate evidence\n");
    process.exitCode = 1;
  }
}
