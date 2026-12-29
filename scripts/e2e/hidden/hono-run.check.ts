/**
 * The acceptance check for the Hono fixture card. A plain script (`bun <file>`), not
 * a bun test file, so `bun test` never finds it. It lives outside the fixture checkout.
 * Env: RUN_ID, WORK_DIR. Exit 0 only when GET /run answers 200 with `run <RUN_ID>`.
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
  const mod = await import(join(workDir, "src", "run-app"));
  if (typeof mod.createRunApp !== "function") fail("createRunApp is not exported");
  const res = await mod.createRunApp(runId).request("/run");
  const text = await res.text();
  if (res.status !== 200) fail(`status ${res.status}, want 200`);
  if (text !== `run ${runId}`) fail("wrong body");
} catch (e) {
  fail(`check failed: ${e instanceof Error ? e.message : String(e)}`);
}
process.exit(0);
