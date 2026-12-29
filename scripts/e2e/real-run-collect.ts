/**
 * A real run of the collector on this machine, in a temp DEVD_HOME: devd's own store open
 * and write functions fill one passing set, a real git repo holds the commit, the collector
 * runs on a copy of the db and writes a bundle, and live-check.ts judges it as a process.
 * It prints the sha256 of the live devd home's devd.db before and after.
 * Usage: bun scripts/e2e/real-run-collect.ts
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devdHome } from "../../src/core/config.ts";
import { evaluate } from "./checks.ts";
import { collectEvidence, hiddenRunner } from "./collect.ts";
import { localRun } from "./run.ts";
import { seedStore } from "./seed-store.ts";

const RUN_ID = crypto.randomUUID();
const CARD = "REAL-1";
const H = createHash("sha256").update("candidate").digest("hex");

function liveHash(): string {
  const p = join(devdHome(process.env), "devd.db");
  return existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "absent";
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const r = await localRun(["git", "-C", dir, ...args], { timeout_s: 60 });
  if (r.exit !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

async function liveCheck(argv: string[]): Promise<number> {
  const r = await localRun([process.execPath, join(import.meta.dir, "live-check.ts"), ...argv], {
    timeout_s: 60,
  });
  console.log(`live-check exit=${r.exit} ${r.stdout.trim()}`);
  return r.exit;
}

const before = liveHash();
console.log(`live devd.db sha256 before: ${before}`);
const root = mkdtempSync(join(tmpdir(), "e2e-real-"));
const home = join(root, "devd-home");
const dbPath = join(home, "devd.db");

const repo = join(root, "repo");
await localRun(["git", "init", "-q", repo]);
await git(repo, "config", "user.email", "t@example.invalid");
await git(repo, "config", "user.name", "t");
writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
writeFileSync(join(repo, "check.sh"), "grep -q 'x = 2' a.ts\n");
await git(repo, "add", ".");
await git(repo, "commit", "-qm", "base");
const base = await git(repo, "rev-parse", "HEAD");
writeFileSync(join(repo, "a.ts"), "export const x = 2;\n");
await git(repo, "commit", "-qam", "change");
const commit = await git(repo, "rev-parse", "HEAD");

const tree = await git(repo, "rev-parse", `${commit}^{tree}`);
const { writers } = seedStore(dbPath, { card: CARD, commit, tree });
console.log(`write functions used: ${writers.join(", ")}`);
const copy = join(root, "copy.db");
copyFileSync(dbPath, copy);

const bundleDir = join(root, "bundle");
const evidence = await collectEvidence({
  storePath: copy,
  card: CARD,
  runId: RUN_ID,
  machine: "this-vm",
  repo,
  base,
  run: localRun,
  readCard: async () => ({ done: true }),
  hidden: hiddenRunner(localRun, repo, ["sh", "check.sh"], RUN_ID),
  bundleDir,
});
const verdict = evaluate(evidence);
console.log(`evidence: ${JSON.stringify(evidence)}`);
console.log(`verdict: ${JSON.stringify(verdict)}`);
const report = join(root, "report.json");
writeFileSync(
  report,
  JSON.stringify({
    run_id: RUN_ID,
    provenance: { binary_sha256: H, installer_sha256: H, plugin_sha256: H },
    sessions: evidence.sessions,
    result: verdict,
  }),
);
const argv = [
  report,
  "--bundle",
  bundleDir,
  "--machine",
  "this-vm",
  "--run-id",
  RUN_ID,
  "--binary-sha256",
  H,
  "--installer-sha256",
  H,
  "--plugin-sha256",
  H,
];
const good = await liveCheck(argv);
const part = join(bundleDir, "landing.json");
const bytes = readFileSync(part);
bytes[10] = bytes[10] === 0x61 ? 0x62 : 0x61;
writeFileSync(part, bytes);
const bad = await liveCheck(argv);
const after = liveHash();
console.log(`live devd.db sha256 after:  ${after}`);
const ok = verdict.pass && good === 0 && bad === 1 && before === after;
console.log(ok ? "REAL RUN OK" : "REAL RUN FAILED");
process.exit(ok ? 0 : 1);
