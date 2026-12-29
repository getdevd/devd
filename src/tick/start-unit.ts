import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { devdHome } from "../core/config.ts";
import { CLAIM_GRACE_MS, type GroomUnits } from "./groom-unit.ts";

/**
 * A session start of the tick runs as its own transient systemd unit, so the end of the pass
 * does not cut it. The unit writes its exit code and output to a directory of the devd home; the
 * pass that finds the result reads it. Same pattern as `groom-unit.ts`.
 */

/** The run time limit (s) of a start unit. */
const START_MAX_S = 600;
/** A directory this old (ms) is removed by the collector whatever it holds. */
const START_KEEP_MS = 24 * 60 * 60_000;
const SETENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What the tick needs to start a session in its own unit. */
export type StartUnits = {
  readonly units: Pick<GroomUnits, "platform" | "launch" | "active">;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The command that runs this same devd: its own executable, plus the script when run from source. */
  readonly exe: readonly string[];
};

/** The command that starts this devd again: the binary, plus the script when run from source. */
export function selfCommand(): string[] {
  const source = process.argv[1]?.endsWith(".ts") === true;
  return [process.execPath, ...(source ? [resolve(process.argv[1] ?? "src/cli/main.ts")] : [])];
}

/**
 * True when this process is devd itself: the compiled binary, or the devd entry run by bun. A test
 * runner or another host program is not, and a unit that re-ran it would not be a devd start.
 */
export function runsAsDevd(): boolean {
  if (!(process.execPath.split("/").at(-1) ?? "").startsWith("bun")) return true;
  return /(^|\/)cli\/main\.ts$/.test(process.argv[1] ?? "");
}

/** True when the start can run in its own unit: the seam is set and the machine runs systemd. */
export const startUnitsReady = (s: StartUnits | undefined): s is StartUnits =>
  s !== undefined && (s.units.platform ?? process.platform) === "linux";

/** What one start is for: read from the arguments of `devd spawn`. */
export type StartKey = {
  readonly role: string;
  readonly verifier: boolean;
  /** The card, the retro period or the project the start is for. */
  readonly id: string;
  readonly project: string;
  readonly card: string;
};

const flagValue = (argv: readonly string[], flag: string): string | undefined => {
  const at = argv.indexOf(flag);
  return at < 0 ? undefined : argv[at + 1];
};

/** The key of a `devd spawn <role> ...` start; null for any other command. */
export function startKeyOf(argv: readonly string[]): StartKey | null {
  if (argv[0] !== "spawn" || argv[1] === undefined) return null;
  const card = flagValue(argv, "--card") ?? "";
  const project = flagValue(argv, "--project") ?? "";
  const id = card || flagValue(argv, "--period") || project;
  if (id === "") return null;
  return { role: argv[1], verifier: argv.includes("--verifier"), id, project, card };
}

/**
 * The unit name of a start; it holds the card and is the dedupe: one live start for each. The
 * name also holds a hash of the devd home, because systemd names are shared by every home on the
 * machine and a start of another home must never find its name taken.
 */
export function startUnitName(
  env: Readonly<Record<string, string | undefined>>,
  key: StartKey,
): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "-");
  const sha = createHash("sha256")
    .update(`${devdHome(env)}:${key.role}:${key.verifier}:${key.id}`)
    .digest("hex");
  return `devd-start-${clean(key.role)}${key.verifier ? "-verifier" : ""}-${clean(key.id)}-${sha.slice(0, 8)}`;
}

export const startDir = (env: Readonly<Record<string, string | undefined>>, unit: string): string =>
  join(devdHome(env), "start", unit);

const ClaimSchema = z.object({
  at: z.number(),
  unit: z.string(),
  role: z.string(),
  verifier: z.boolean(),
  project: z.string(),
  card: z.string(),
});
export type StartClaim = z.infer<typeof ClaimSchema>;

export function readClaim(dir: string): StartClaim | null {
  try {
    return ClaimSchema.parse(JSON.parse(readFileSync(join(dir, "claim.json"), "utf8")));
  } catch {
    return null;
  }
}

/** The finished start of a directory: its exit code and output; null while no result is there. */
export function readStartResult(
  dir: string,
): { exitCode: number | null; stdout: string; stderr: string } | null {
  const codeFile = join(dir, "code");
  if (!existsSync(codeFile)) return null;
  const read = (name: string): string => {
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch {
      return "";
    }
  };
  const code = Number.parseInt(readFileSync(codeFile, "utf8").trim(), 10);
  return {
    exitCode: Number.isNaN(code) ? null : code,
    stdout: read("out"),
    stderr: read("err"),
  };
}

/**
 * Starts the unit of one start. The directory is the claim: a non-recursive `mkdirSync` that
 * fails with EEXIST says the start is already launched. False when the unit did not start; the
 * directory is then removed.
 */
export function launchStart(
  s: StartUnits,
  key: StartKey,
  argv: readonly string[],
  cwd: string,
  now: number,
): boolean {
  const unit = startUnitName(s.env, key);
  const dir = startDir(s.env, unit);
  mkdirSync(join(devdHome(s.env), "start"), { recursive: true });
  mkdirSync(dir);
  const claim: StartClaim = {
    at: now,
    unit,
    role: key.role,
    verifier: key.verifier,
    project: key.project,
    card: key.card,
  };
  writeFileSync(join(dir, "claim.json"), JSON.stringify(claim));
  // The wrapper keeps the exit code and the output; the code file appears last, by rename.
  const script = join(dir, "run.sh");
  writeFileSync(
    script,
    [
      'dir="$1"; shift',
      '"$@" >"$dir/out" 2>"$dir/err" </dev/null',
      'echo $? >"$dir/code.tmp"',
      'mv "$dir/code.tmp" "$dir/code"',
      "",
    ].join("\n"),
  );
  const env = Object.fromEntries(
    Object.entries(s.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
  // Each variable goes by name, so no value is in the argument list.
  const args = [
    "--user",
    "--unit",
    unit,
    "--collect",
    "--same-dir",
    `--property=RuntimeMaxSec=${START_MAX_S}`,
    ...Object.keys(env)
      .filter((k) => SETENV_NAME.test(k))
      .flatMap((k) => ["--setenv", k]),
    "sh",
    script,
    dir,
    ...s.exe,
    ...argv,
  ];
  if (s.units.launch({ unit, args, env, cwd })) return true;
  rmSync(dir, { recursive: true, force: true });
  return false;
}

/** What a start directory holds now. */
export type StartState =
  | { readonly kind: "none" }
  | { readonly kind: "result"; readonly result: NonNullable<ReturnType<typeof readStartResult>> }
  | { readonly kind: "running" }
  | { readonly kind: "ended"; readonly unit: string };

/**
 * The state of the start of `key`. A result is read whatever the age of its claim. With none, a
 * unit that is gone (and past the grace of a young claim) is `ended`, and its directory is
 * removed; a unit that runs is `running`. A directory with no readable claim is dropped.
 */
export function startState(s: StartUnits, key: StartKey, now: number): StartState {
  const unit = startUnitName(s.env, key);
  const dir = startDir(s.env, unit);
  if (!existsSync(dir)) return { kind: "none" };
  const claim = readClaim(dir);
  if (claim === null) {
    rmSync(dir, { recursive: true, force: true });
    return { kind: "none" };
  }
  const result = readStartResult(dir);
  if (result !== null) return { kind: "result", result };
  if (s.units.active(unit) !== "dead" || now - claim.at < CLAIM_GRACE_MS)
    return { kind: "running" };
  // The result may have been written between the two reads.
  const late = readStartResult(dir);
  return late === null ? ended(dir, unit) : { kind: "result", result: late };
}

function ended(dir: string, unit: string): StartState {
  rmSync(dir, { recursive: true, force: true });
  return { kind: "ended", unit };
}

/** Removes the directory of a start whose result was read. */
export function dropStart(s: StartUnits, key: StartKey): void {
  rmSync(startDir(s.env, startUnitName(s.env, key)), { recursive: true, force: true });
}

/** The claim and directory of every start in the devd home. */
export function listStarts(s: StartUnits, now: number): { dir: string; claim: StartClaim }[] {
  const root = join(devdHome(s.env), "start");
  if (!existsSync(root)) return [];
  const out: { dir: string; claim: StartClaim }[] = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    const claim = readClaim(dir);
    if (claim === null || now - claim.at > START_KEEP_MS) {
      rmSync(dir, { recursive: true, force: true });
      continue;
    }
    out.push({ dir, claim });
  }
  return out;
}

/** Writes a result as the unit does: the code file last, by rename. Used by tests. */
export function writeStartResult(
  dir: string,
  result: { exitCode: number; stdout?: string; stderr?: string },
): void {
  writeFileSync(join(dir, "out"), result.stdout ?? "");
  writeFileSync(join(dir, "err"), result.stderr ?? "");
  writeFileSync(join(dir, "code.tmp"), `${result.exitCode}\n`);
  renameSync(join(dir, "code.tmp"), join(dir, "code"));
}
