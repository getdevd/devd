/**
 * Real run for `devd tap-junit` on a Ky clone: a full ava run and a run of test/retry.ts alone
 * must give the same testcase name `retry › <title>` for one test of test/retry.ts.
 * Usage: bun scripts/e2e/ky-tap-names.ts <ky-clone> <out-dir>
 * Exit 0 only when both names equal. Prints the recorded names.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { systemClock } from "../../src/core/clock.ts";
import { MemoryLogger } from "../../src/core/log.ts";
import { run } from "../../src/core/run.ts";

const [kyDir, outDir] = process.argv.slice(2);
if (!kyDir || !outDir) {
  console.error("usage: bun scripts/e2e/ky-tap-names.ts <ky-clone> <out-dir>");
  process.exit(2);
}
const RETRY = ["test", "retry.ts"].join("/");
mkdirSync(outDir, { recursive: true });
const devd = resolve(import.meta.dir, "../../src/cli/main.ts");

async function tapJunit(label: string, avaArgs: string[]): Promise<string> {
  const file = resolve(outDir, `${label}.xml`);
  const r = await run(
    {
      cmd: "bun",
      args: [devd, "tap-junit", "--out", file, "--", "npx", "ava", ...avaArgs],
      purpose: "ky-tap-names: devd tap-junit around ava",
      cwd: kyDir,
      // Same 30 min cap as the tap-junit command: a full Ky ava run takes minutes.
      timeoutMs: 30 * 60 * 1000,
      maxOutputBytes: 256 * 1024 * 1024,
    },
    { clock: systemClock, logger: new MemoryLogger(systemClock) },
  );
  if (!r.ok) throw new Error(`could not start devd tap-junit (${label})`);
  const { stdout, stderr, exitCode } = r.value;
  writeFileSync(join(outDir, `${label}.log`), `${stdout}\n${stderr}\nexit ${exitCode}\n`);
  return readFileSync(file, "utf8");
}

const names = (xml: string): string[] =>
  [...xml.matchAll(/<testcase name="([^"]*)"/g)].map((m) => m[1] ?? "");

// The title is read from ava's own TAP output of the single file, not from a devd report.
const raw = await run(
  {
    cmd: "npx",
    args: ["ava", "--tap", RETRY],
    purpose: "ky-tap-names: read a retry test title from ava",
    cwd: kyDir,
    // Same 30 min cap as the tap-junit runs: Ky ava runs take minutes and must not be cut early.
    timeoutMs: 30 * 60 * 1000,
    maxOutputBytes: 256 * 1024 * 1024,
  },
  { clock: systemClock, logger: new MemoryLogger(systemClock) },
);
if (!raw.ok) throw new Error("could not start ava");
const title = /^ok \d+ - (.+?)\s*$/m.exec(raw.value.stdout)?.[1]?.replace(/^retry › /, "") ?? "";
writeFileSync(join(outDir, "ava-title.txt"), `${title}\n`);

const full = names(await tapJunit("full", ["--tap"]));
const one = names(await tapJunit("single", ["--tap", RETRY]));
const want = `retry › ${title}`;
const inFull = full.includes(want);
const inOne = one.includes(want);
console.log(`full run:   ${full.length} cases, has "${want}": ${inFull}`);
console.log(`single run: ${one.length} cases, has "${want}": ${inOne}`);
process.exit(title !== "" && inFull && inOne ? 0 : 1);
