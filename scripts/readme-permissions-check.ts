// biome-ignore-all lint/style/noRestrictedImports: a check script starts real processes and git itself.
// biome-ignore-all lint/style/noRestrictedGlobals: a check script reads its own arguments.
// biome-ignore-all lint/plugin: a check script reads the tree and runs the CLI itself.
/**
 * Real run: README.md and SECURITY.md state the write boundary that `devd doctor` prints, and
 * each command of "Your first card" prints its usage. No model is called.
 *
 *   bun scripts/readme-permissions-check.ts --out <dir> [--base <rev>]
 *       Before the merge, on this checkout: builds the CLI, runs `devd doctor` and the
 *       `--help` of each command of "Your first card" in a scratch devd home with a one-machine
 *       config, and checks the text of both documents. The same text check on the documents of
 *       the base commit must fail.
 *   bun scripts/readme-permissions-check.ts --installed --out <dir>
 *       After the deploy, from this checkout (the landed commit): prints the version of the
 *       installed `devd`, and whether its release tag holds the landed commit. It repeats the
 *       checks with the installed `devd` and the documents of that tag. It writes nothing to the
 *       store of HQ (the scratch home is its own) and calls no model.
 *
 * Exit 0 and `RESULT: PASS`; exit 1 and `RESULT: FAIL` when a check is not true; exit 2 and
 * `RESULT: CANNOT JUDGE` when the installed version does not hold the landed commit.
 * The report is <dir>/report.txt.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  boundaryChecks,
  type Docs,
  docChecks,
  LINUX_LINE,
  MACOS_LINE,
} from "../test/helpers/readme-permissions.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const installed = process.argv.includes("--installed");
const outArg = arg("--out");
if (outArg === undefined)
  throw new Error(
    "usage: bun scripts/readme-permissions-check.ts [--installed] --out <dir> [--base <rev>]",
  );
const out = resolve(outArg);
const here = resolve(import.meta.dir, "..");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const lines: string[] = [];
const say = (l: string) => {
  lines.push(l);
  console.log(l);
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
let failed = false;
const check = (what: string, ok: boolean) => {
  say(`${ok ? "ok" : "FAIL"}: ${what}`);
  if (!ok) failed = true;
};
process.on("uncaughtException", (e) => {
  say(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
  finish("FAIL");
});

const git = (...args: string[]) =>
  spawnSync("git", args, { cwd: here, encoding: "utf8", timeout: 120_000, maxBuffer: 1 << 26 });
const show = (rev: string, file: string): string => {
  const r = git("show", `${rev}:${file}`);
  if (r.status !== 0) throw new Error(`git show ${rev}:${file}: ${r.stderr}`);
  return r.stdout;
};
const docsAt = (rev: string): Docs => ({
  readme: show(rev, "README.md"),
  security: show(rev, "SECURITY.md"),
});

/** A scratch devd home with a one-machine config: no `machines` and no `hq`. */
const home = mkdtempSync(join(tmpdir(), "readme-permissions-"));
writeFileSync(join(home, "config.json"), "{}\n");
const devd = (bin: string, ...args: string[]) =>
  spawnSync(bin, args, {
    cwd: home,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, DEVD_HOME: home },
  });

/** The text after `write boundary: ` in the doctor output, or null when no line has it. */
function doctorBoundary(bin: string): string | null {
  const r = devd(bin, "doctor");
  writeFileSync(join(out, "doctor.txt"), `${r.stdout}${r.stderr}`);
  const line = r.stdout.split("\n").find((l) => l.includes("write boundary: "));
  return line === undefined ? null : line.slice(line.indexOf("write boundary: ") + 16).trim();
}

/** The doctor line and the usage of each command of "Your first card", with the given devd. */
function runChecks(bin: string, docs: Docs, label: string) {
  const text = doctorBoundary(bin);
  say(`${label}: doctor prints write boundary: ${text ?? "(no such line)"}`);
  check(`${label}: doctor prints a write boundary line`, text !== null);
  // Only the checkout run compares with the constants of this source; a release may differ.
  if (!installed) {
    if (process.platform === "linux")
      check(`${label}: on Linux the line is the path deny only text`, text === LINUX_LINE);
    else check(`${label}: the line is the macOS text`, text === MACOS_LINE);
  }
  for (const c of boundaryChecks(docs, text ?? "\u0000")) check(`${label}: ${c.what}`, c.ok);
  for (const args of [["init"], ["repo", "add"], ["digest"]]) {
    const r = devd(bin, ...args, "--help");
    const name = `devd ${args.join(" ")} --help`;
    check(
      `${label}: ${name} exits 0 and prints its usage`,
      r.status === 0 && r.stdout.includes(`usage: devd ${args.join(" ")}`),
    );
  }
}

if (installed) {
  const bin = Bun.which("devd");
  if (bin === null) {
    say("no installed devd on PATH");
    finish("CANNOT JUDGE");
  }
  git("fetch", "--quiet", "--tags", "origin");
  const shown = devd(bin ?? "devd", "--version");
  const version = shown.status === 0 ? (shown.stdout.trim().split(/\s+/)[0] ?? "") : "";
  const commit = git("rev-parse", "HEAD").stdout.trim();
  say(`installed version: ${version === "" ? "unknown" : version}`);
  say(`landed commit (head of this checkout): ${commit}`);
  const tag = `refs/tags/v${version}`;
  const tagged = version !== "" && git("rev-parse", "--verify", "--quiet", `${tag}^{commit}`);
  const held =
    tagged !== false &&
    tagged.status === 0 &&
    git("merge-base", "--is-ancestor", commit, tag).status === 0;
  say(`release tag v${version} holds it: ${held}`);
  if (!held) finish("CANNOT JUDGE");
  const docs = docsAt(tag);
  runChecks(bin ?? "devd", docs, "installed");
  finish(failed ? "FAIL" : "PASS");
}

// A real run on this checkout, before the merge.
const base = arg("--base") ?? git("merge-base", "HEAD", "origin/main").stdout.trim();
say(`base commit ${base.slice(0, 12)}`);
const bin = join(out, "devd");
const built = spawnSync("bash", ["scripts/build-binary.sh", bin], {
  cwd: here,
  encoding: "utf8",
  timeout: 300_000,
});
writeFileSync(join(out, "build.txt"), `${built.stdout}${built.stderr}`);
check("scripts/build-binary.sh exits 0", built.status === 0);
const now: Docs = {
  readme: await Bun.file(join(here, "README.md")).text(),
  security: await Bun.file(join(here, "SECURITY.md")).text(),
};
runChecks(bin, now, "checkout");
for (const c of docChecks(now, await Bun.file(join(here, "src/sessions/claude/launch.ts")).text()))
  check(`checkout documents: ${c.what}`, c.ok);
const old = docsAt(base);
const oldText = doctorBoundary(bin);
const oldFails = boundaryChecks(old, oldText ?? "\u0000").some((c) => !c.ok);
check("the same text check on the documents of the base commit fails", oldFails);
finish(failed ? "FAIL" : "PASS");
