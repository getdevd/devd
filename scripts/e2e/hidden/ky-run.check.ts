/**
 * The acceptance check for the Ky fixture card. A plain script (`bun <file>`), not
 * a bun test file, so `bun test` never finds it. It lives outside the fixture checkout.
 * Env: RUN_ID, WORK_DIR. Exit 0 only when runUrl(RUN_ID) is the exact expected string.
 */
import { join } from "node:path";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const runId = process.env.RUN_ID;
const workDir = process.env.WORK_DIR;
if (!runId) fail("RUN_ID is not set");
if (!workDir) fail("WORK_DIR is not set");

try {
  const mod = await import(join(workDir, "source", "run-url"));
  if (typeof mod.runUrl !== "function") fail("runUrl is not exported");
  if (mod.runUrl(runId) !== `https://example.test/run/${runId}`) fail("wrong url");
} catch (e) {
  fail(`check failed: ${e instanceof Error ? e.message : String(e)}`);
}
process.exit(0);
