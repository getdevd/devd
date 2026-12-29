/**
 * The acceptance check for the Click fixture card. A plain script (`bun <file>`), not
 * a bun test file, so `bun test` never finds it. It lives outside the fixture checkout.
 * Env: RUN_ID, WORK_DIR. Exit 0 only when run_url(RUN_ID) is the exact expected string.
 * It loads the file by path with python3, so it does not import click.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { run } from "../../../src/core/run.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const runId = process.env.RUN_ID;
const workDir = process.env.WORK_DIR;
if (!runId) fail("RUN_ID is not set");
if (!workDir) fail("WORK_DIR is not set");

const file = join(workDir, "src", "click", "run_url.py");
if (!existsSync(file)) fail("src/click/run_url.py does not exist");

const PY = [
  "import importlib.util, sys",
  "spec = importlib.util.spec_from_file_location('run_url_under_check', sys.argv[1])",
  "mod = importlib.util.module_from_spec(spec)",
  "spec.loader.exec_module(mod)",
  "fn = getattr(mod, 'run_url', None)",
  "if not callable(fn):",
  "    sys.stderr.write('run_url is not defined\\n')",
  "    sys.exit(2)",
  "sys.stdout.write(fn(sys.argv[2]))",
].join("\n");

const res = await run(
  {
    cmd: "python3",
    args: ["-I", "-c", PY, file, runId],
    purpose: "load run_url.py and call run_url",
    timeoutMs: 10_000,
  },
  { clock: systemClock, logger: new MemoryLogger(systemClock) },
);
if (!res.ok) fail(`python3 failed to start: ${res.error.kind}`);
if (res.value.exitCode !== 0) fail(`check failed: ${res.value.stderr.trim().split("\n").pop()}`);
if (res.value.stdout !== `https://example.test/run/${runId}`) fail("wrong url");
process.exit(0);
