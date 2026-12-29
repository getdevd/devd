// Real run: the chief of staff session shows the name that `devd config set chief_of_staff.display_name` stores.
//
// usage: bun scripts/chief-name-check.ts --out DIR [--installed | --real-claude]
//
// Default: builds the CLI of this checkout. In a scratch home, with a stand-in `claude` that
// stays alive and records its arguments, it sets `Boss` and then plain `123` through the real
// CLI (no JSON quotes), starts `em` and resumes it for each name, and reads the launch
// arguments. The stored setting must be the string. The launch pair must be
// `--remote-control test-<name> --name test-<name>`; the store row stays `em`.
//
// --installed: the same, with the installed `devd`, and it records the version and the help
// of the installed `claude`: both `--name` and `--remote-control` must be there. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit
// of this checkout. It reads and writes only its scratch folder.
//
// --real-claude: this checkout and the installed real `claude`, no stand-in, in an isolated
// proof home. It sets `123`, starts `em` with a harmless prompt, and reads the process
// arguments, a real reply of Claude and the store name.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
import { Database } from "bun:sqlite";
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { systemClock } from "../src/core/clock.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const outArg = argv.indexOf("--out") < 0 ? undefined : argv[argv.indexOf("--out") + 1];
if (outArg === undefined || (argv.includes("--installed") && argv.includes("--real-claude"))) {
  console.error("usage: bun scripts/chief-name-check.ts --out DIR [--installed | --real-claude]");
  process.exit(2);
}
const out = resolve(outArg);
const installed = argv.includes("--installed");
const real = argv.includes("--real-claude");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
let failures = 0;
const check = (ok: boolean, what: string): boolean => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures += 1;
  return ok;
};

const home = join(out, "scratch", "devd");
const userHome = join(out, "scratch", "home");
const stand = join(out, "scratch", "stand-in");
const launchLog = join(out, "scratch", "launches.log");
const bin = join(out, "bin");
const DEADLINE = systemClock.now() + (real ? 420_000 : 280_000);

/** The environment of a child: the session and tool variables of the caller never reach the scratch run. */
const baseEnv = (): Record<string, string> => ({
  PATH: `${installed ? "" : `${bin}:`}${real ? "" : `${stand}:`}${process.env.PATH ?? ""}`,
  HOME: userHome,
  DEVD_HOME: home,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "",
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
});

const sh = (
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number; plain?: boolean } = {},
) => {
  const left = Math.floor((DEADLINE - systemClock.now()) / 1000) - 5;
  const r = spawnSync(
    "timeout",
    ["-k", "5", String(Math.max(1, Math.min(o.seconds ?? 120, left))), ...cmd],
    {
      cwd: o.cwd ?? here,
      env: o.plain === true ? { ...process.env, ...o.env } : { ...baseEnv(), ...o.env },
      encoding: "utf8",
      killSignal: "SIGKILL",
    },
  );
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const devd = (args: string[], env: Record<string, string> = {}) => sh(["devd", ...args], { env });

function finish(result: "PASS" | "FAIL" | "CANNOT JUDGE"): never {
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
}

/** The words after `--name`/`--remote-control` of each recorded launch of the stand-in. */
type Kind = "start" | "resume";
function launches(): { kind: Kind; remote: string; name: string }[] {
  if (!existsSync(launchLog)) return [];
  return readFileSync(launchLog, "utf8")
    .split("---\n")
    .filter((b) => b.trim() !== "")
    .map((b) => {
      const a = b.trim().split("\n");
      const at = (f: string) => a[a.indexOf(f) + 1] ?? "";
      return {
        kind: a.includes("--resume") ? "resume" : "start",
        remote: at("--remote-control"),
        name: at("--name"),
      };
    });
}

async function until(what: string, ok: () => boolean, seconds = 60): Promise<boolean> {
  const end = systemClock.now() + seconds * 1000;
  while (systemClock.now() < end) {
    if (ok()) return true;
    await systemClock.sleep(500);
  }
  say(`timed out: ${what}`);
  return false;
}

const NameRow = z.object({ name: z.string() });
const storedNames = (): string[] => {
  const db = new Database(join(home, "devd.db"), { readonly: true });
  try {
    return z
      .array(NameRow)
      .parse(db.query("SELECT DISTINCT name FROM sessions").all())
      .map((r) => r.name);
  } finally {
    db.close();
  }
};

const ConfigFile = z.object({
  chief_of_staff: z.object({ display_name: z.unknown() }).optional(),
});
const configValue = (): unknown =>
  ConfigFile.parse(JSON.parse(readFileSync(join(home, "config.json"), "utf8"))).chief_of_staff
    ?.display_name;

function seed(): void {
  mkdirSync(home, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ claude_model: real ? "claude-haiku-5-5" : "stand-in-model" }),
  );
  if (!real) {
    mkdirSync(stand, { recursive: true });
    const script = join(stand, "claude");
    writeFileSync(
      script,
      `#!/bin/bash
if [ "$1" = "--version" ]; then echo "2.0.0 (stand-in)"; exit 0; fi
{ printf '%s\\n' "$@"; echo "---"; } >> ${JSON.stringify(launchLog)}
exec sleep 900
`,
      { mode: 0o755 },
    );
  } else {
    // The proof home uses the login of the real Claude by a link; the file is never read or printed here.
    // Without these settings Claude stops at its first-run and permission screens.
    writeFileSync(
      join(userHome, ".claude.json"),
      JSON.stringify({ hasCompletedOnboarding: true, theme: "dark" }),
    );
    mkdirSync(join(userHome, ".claude"), { recursive: true });
    writeFileSync(
      join(userHome, ".claude", "settings.json"),
      JSON.stringify({ skipDangerousModePermissionPrompt: true }),
    );
    const login = join(process.env.HOME ?? "", ".claude", ".credentials.json");
    if (existsSync(login)) {
      mkdirSync(join(userHome, ".claude"), { recursive: true });
      symlinkSync(login, join(userHome, ".claude", ".credentials.json"));
    }
  }
}

function build(): void {
  mkdirSync(bin, { recursive: true });
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), join(bin, "devd")], {
    seconds: 300,
    plain: true,
  });
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    finish("FAIL");
  }
}

function installedHeld(): boolean {
  const shown = sh(["devd", "--version"], { seconds: 60 });
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = sh(["git", "-C", here, "rev-parse", "HEAD"], { plain: true }).out;
  say(`installed devd: ${version === "" ? "unknown" : version}; checkout commit: ${commit}`);
  if (version === "" || commit === "") return false;
  return (
    sh(["git", "-C", here, "merge-base", "--is-ancestor", commit, `refs/tags/v${version}`], {
      plain: true,
    }).code === 0
  );
}

/** True when `devd sessions` ran and lists a running session; a failed read counts as running. */
const emRunning = (): boolean => {
  const r = devd(["sessions"]);
  return r.code !== 0 || r.out.includes(" running ");
};

/** Stops the proof session and checks that it is gone; a failure counts. */
async function stopEm(): Promise<void> {
  const r = devd(["stop", "em"]);
  const gone = await until("em gone", () => !emRunning(), 30);
  check(r.code === 0 && gone, `stop em: exit ${r.code}, session gone: ${gone}`);
}

async function stand_in_phase(name: string): Promise<void> {
  say(`--- name ${name}`);
  const set = devd(["config", "set", "chief_of_staff.display_name", name], { DEVD_ROLE: "em" });
  check(set.code === 0, `config set ${name} exits 0`);
  check(configValue() === name, `the stored setting is the string ${JSON.stringify(name)}`);
  const want = [`--remote-control test-${name}`, `--name test-${name}`];
  const kinds: Kind[] = ["start", "resume"];
  for (const kind of kinds) {
    const before = launches().length;
    const r = kind === "start" ? devd(["spawn", "em"]) : devd(["resume", "em"]);
    check(r.code === 0, `${kind} em exits 0`);
    const seen = await until(`a launch after ${kind}`, () => launches().length > before);
    const got = launches()[before];
    check(
      seen && got?.kind === kind && got.remote === `test-${name}` && got.name === `test-${name}`,
      `${kind}: launch holds ${want.join(" ")} (got ${got === undefined ? "none" : `--remote-control ${got.remote} --name ${got.name}`})`,
    );
    await stopEm();
  }
  check(
    storedNames().every((n) => n === "em") && storedNames().length === 1,
    `the store name stays em (rows: ${storedNames().join(",")})`,
  );
}

/** The arguments of the process whose command line holds `needle`, read from /proc. */
function processArgs(needle: string): string[] | null {
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      const a = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (a.includes(needle) && a.includes("--remote-control")) return a;
    } catch {
      // The process ended.
    }
  }
  return null;
}

const Line = z.object({
  type: z.string(),
  message: z
    .object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
    .optional(),
});

/** The text of an assistant transcript line; "" for any other line. */
function assistantText(line: string): string {
  try {
    const m = Line.safeParse(JSON.parse(line));
    if (!m.success || m.data.type !== "assistant") return "";
    return (m.data.message?.content ?? [])
      .map((c) => c.text ?? "")
      .join("")
      .trim();
  } catch {
    return "";
  }
}

/** The text of the first assistant message in the transcript of `sessionId`; "" when none. */
function findReply(sessionId: string): string {
  const root = join(userHome, ".claude", "projects");
  if (!existsSync(root)) return "";
  const files = readdirSync(root, { recursive: true, encoding: "utf8" });
  for (const f of files.filter((n) => n.endsWith(`${sessionId}.jsonl`))) {
    const hit = readFileSync(join(root, f), "utf8")
      .split("\n")
      .map(assistantText)
      .find((t) => t !== "");
    if (hit !== undefined) return hit;
  }
  return "";
}

async function real_phase(): Promise<void> {
  let reply = "";
  const commit = sh(["git", "-C", here, "rev-parse", "HEAD"], { plain: true }).out;
  const version = sh(["claude", "--version"], { plain: true });
  say(`checkout commit: ${commit}`);
  say(`claude version: ${version.out}`);
  check(version.code === 0, "the real claude answers --version");
  const set = devd(["config", "set", "chief_of_staff.display_name", "123"], { DEVD_ROLE: "em" });
  check(set.code === 0 && configValue() === "123", "plain 123 is stored as the string 123");
  const r = devd([
    "spawn",
    "em",
    "--prompt",
    "This is a proof run. Reply with exactly the word PONG and do nothing else.",
  ]);
  check(r.code === 0, "spawn em exits 0");
  const db = new Database(join(home, "devd.db"), { readonly: true });
  const row = db.query("SELECT session_id FROM sessions ORDER BY started_at DESC LIMIT 1").get();
  db.close();
  const parsed = z.object({ session_id: z.string() }).safeParse(row);
  if (!parsed.success) {
    check(false, "the store holds the em session");
    return;
  }
  const id = parsed.data;
  const args = processArgs(id.session_id);
  const pair = (f: string) => args?.[args.indexOf(f) + 1];
  say(
    `process arguments: ${args === null ? "none" : args.filter((a) => /^(--remote-control|--name|test-123)$/.test(a)).join(" ")}`,
  );
  check(
    pair("--remote-control") === "test-123" && pair("--name") === "test-123",
    "the process has --remote-control test-123 and --name test-123",
  );
  const replied = await until("a real Claude reply", () => findReply(id.session_id) !== "", 240);
  reply = findReply(id.session_id);
  if (replied) say(`Claude response: ${JSON.stringify(reply)}`);
  check(
    replied && /PONG/.test(reply),
    "Claude answered the request with a real reply containing PONG",
  );
  check(
    storedNames().length === 1 && storedNames()[0] === "em",
    `the store name is em (rows: ${storedNames().join(",")})`,
  );
  await stopEm();
}

/** Records the version and the help lines of the installed claude for both naming options. */
function claudeSupport(): void {
  const v = sh(["claude", "--version"], { plain: true });
  const h = sh(["claude", "--help"], { plain: true });
  say(`installed claude version: ${v.out}`);
  const opts = h.out
    .split("\n")
    .filter((l) => /^\s+(-n, )?--name\b|^\s+--remote-control\b/.test(l));
  for (const l of opts) say(`claude help: ${l.trim().slice(0, 100)}`);
  check(
    opts.some((l) => /--name\b/.test(l)) && opts.some((l) => /--remote-control\b/.test(l)),
    "the installed claude lists --name and --remote-control",
  );
}

async function main(): Promise<void> {
  say(`mode: ${real ? "real claude" : installed ? "installed devd" : "this checkout"}`);
  if (installed && !installedHeld()) {
    say("the installed devd does not hold the head commit of this checkout");
    finish("CANNOT JUDGE");
  }
  if (!installed) build();
  seed();
  try {
    if (real) {
      await real_phase();
    } else {
      if (installed) claudeSupport();
      for (const name of ["Boss", "123"]) await stand_in_phase(name);
    }
  } finally {
    if (emRunning()) await stopEm();
  }
  finish(failures === 0 ? "PASS" : "FAIL");
}

await main();
