// Real run of `devd doctor` with a codex that lacks `/bin/true`, as a Mac does.
//
// usage: bun scripts/codex-probe-check.ts --out DIR [--installed] [--base REV]
//
// In a scratch home with a Codex Engineer in its config, the built devd runs `devd doctor`. A
// stand-in `codex` is first on the path. It accepts the login check; its `sandbox` command really
// runs the given program, but answers "No such file or directory" for `/bin/true`; it answers the
// question about the trusted hooks as a real codex does; and it writes each command that its
// sandbox ran to a log.
//   - base commit (--base, default: the parent of the commit that added this script): the output
//     holds "Codex workspace sandbox is unavailable";
//   - head: the output holds the `ok` line of `codex engineer` and the log shows `/bin/sh -c true`.
//
// --installed: the head steps only, with the installed `devd`. It ends with RESULT: CANNOT JUDGE
// when the release of the installed `devd` does not hold the head commit of this checkout.
// It writes only in its scratch folder. No model and no real codex run.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git, the built devd and the shell itself.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const out = flag("--out");
if (out === undefined) {
  console.error("usage: bun scripts/codex-probe-check.ts --out DIR [--installed] [--base REV]");
  process.exit(2);
}
const installed = argv.includes("--installed");
const outDir: string = resolve(out);
mkdirSync(outDir, { recursive: true });
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const finish = (result: "PASS" | "FAIL" | "CANNOT JUDGE"): never => {
  say(`RESULT: ${result}`);
  writeFileSync(join(outDir, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
};
const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
/** The environment of a child: the session and tool variables of the caller never reach the run. */
const cleanEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] => e[1] !== undefined && !/^(DEVD_|CLAUDE|ANTHROPIC)/.test(e[0]),
    ),
  );
const sh = (cmd: string[], o: { cwd?: string; env?: Record<string, string>; seconds?: number }) => {
  const r = spawnSync(cmd[0] ?? "", cmd.slice(1), {
    cwd: o.cwd ?? here,
    env: { ...cleanEnv(), ...o.env },
    encoding: "utf8",
    timeout: (o.seconds ?? 120) * 1000,
    killSignal: "SIGKILL",
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const git = (...args: string[]): string => {
  const r = sh(["git", "-C", here, ...args], {});
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

/** Builds the CLI of this tree, or of the commit `base`, into `dir/devd-bin`. */
function build(dir: string, base: string | undefined): string {
  const bin = join(dir, "devd-bin");
  mkdirSync(bin, { recursive: true });
  let src = here;
  if (base !== undefined) {
    src = join(dir, "base-src");
    git("worktree", "add", "--detach", src, base);
    symlinkSync(join(here, "node_modules"), join(src, "node_modules"));
  }
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), join(bin, "devd")], {
    cwd: src,
    seconds: 300,
  });
  if (base !== undefined) git("worktree", "remove", "--force", src);
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    finish("FAIL");
  }
  return bin;
}

/** Tells whether the release tag of the installed `devd` holds the head commit of this checkout. */
function installedHeld(): { version: string; commit: string; held: boolean } {
  const shown = sh(["devd", "--version"], { seconds: 60 });
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = sh(["git", "-C", here, "rev-parse", "HEAD"], {}).out;
  if (version === "" || commit === "") return { version, commit, held: false };
  const held =
    sh(["git", "-C", here, "merge-base", "--is-ancestor", commit, `refs/tags/v${version}`], {})
      .code === 0;
  return { version, commit, held };
}

/** The stand-in codex: a Mac has no `/bin/true`, and its sandbox runs the given program. */
const STANDIN = `import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
// devd gives codex a clean environment, so the log sits next to this file.
const log = join(dirname(process.argv[1] ?? ""), "sandbox.log");
const home = process.env.CODEX_HOME ?? "";
if (args[0] === "--version") { console.log("codex-cli 0.180.0"); process.exit(0); }
if (args[0] === "login") process.exit(0);
if (args[0] === "sandbox") {
  const command = args.slice(args.indexOf("--") + 1);
  appendFileSync(log, command.join(" ") + "\\n");
  if (command[0] === "/bin/true") {
    console.error("sandbox-exec: execvp() of '/bin/true' failed: No such file or directory");
    process.exit(1);
  }
  const r = spawnSync(command[0] ?? "", command.slice(1), { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
if (args.includes("app-server")) {
  const verbs = {
    preToolUse: "codex-pre-tool",
    sessionStart: "codex-session-start",
    userPromptSubmit: "codex-prompt-submit",
    stop: "codex-stop",
  };
  const hooks = Object.entries(verbs).map(([eventName, verb]) => ({
    eventName,
    command: "devd hook " + verb,
    enabled: true,
    trustStatus: "trusted",
    sourcePath: join(home, "hooks.json"),
    matcher: null,
  }));
  console.log(JSON.stringify({ id: 1, result: {} }));
  console.log(JSON.stringify({ id: 2, result: { data: [{ errors: [], hooks }] } }));
  setTimeout(() => process.exit(0), 200);
} else process.exit(0);
`;

/** One phase: the real `devd doctor` of a build, with the stand-in codex. Returns the output and the log. */
function phase(tag: string, base: string | undefined): { text: string; ran: string } {
  const dir = join(outDir, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const bin = installed ? "" : build(dir, base);
  const home = join(dir, "home");
  const codexHome = join(home, "codex");
  const stub = join(dir, "stub");
  const log = join(stub, "sandbox.log");
  mkdirSync(join(home, ".devd"), { recursive: true });
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  mkdirSync(stub, { recursive: true });
  writeFileSync(join(stub, "codex.ts"), STANDIN);
  writeFileSync(
    join(stub, "codex"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(stub, "codex.ts")}" "$@"\n`,
  );
  chmodSync(join(stub, "codex"), 0o755);
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ engineer_runners: { codex: { home: codexHome } } }),
  );
  writeFileSync(log, "");
  say(
    `--- phase ${tag}: devd ${installed ? "(installed)" : base === undefined ? "(this tree)" : `(commit ${base})`}`,
  );
  const r = sh(["devd", "doctor"], {
    cwd: dir,
    seconds: 120,
    env: {
      HOME: home,
      DEVD_HOME: join(home, ".devd"),
      PATH: `${stub}:${bin === "" ? "" : `${bin}:`}${process.env.PATH ?? ""}`,
    },
  });
  const text = `${r.out}\n${r.err}`;
  const keep = text.split("\n").filter((l) => /codex/i.test(l));
  say(`devd doctor: exit ${r.code}`);
  for (const l of keep) say(`  | ${l}`);
  const ran = readFileSync(log, "utf8");
  say(`sandbox log: ${ran.trim().split("\n").join(" ; ")}`);
  return { text, ran };
}

const headChecks = (p: { text: string; ran: string }): void => {
  check(
    p.text.split("\n").some((l) => /^ok\s+codex engineer/.test(l)),
    "the output has the ok line of codex engineer",
  );
  check(!p.text.includes("Codex workspace sandbox is unavailable"), "no sandbox refusal");
  check(p.ran.split("\n").includes("/bin/sh -c true"), "the sandbox ran /bin/sh -c true");
};

if (installed) {
  const held = installedHeld();
  say(
    `installed version: ${held.version || "(unreadable)"}; head commit ${held.commit || "(unreadable)"}`,
  );
  if (!held.held) {
    say("the release of the installed devd does not hold the head commit of this checkout");
    finish("CANNOT JUDGE");
  }
  headChecks(phase("installed", undefined));
} else {
  headChecks(phase("head", undefined));
  const added = git("log", "--diff-filter=A", "--format=%H", "--", "scripts/codex-probe-check.ts")
    .split("\n")
    .at(-1);
  const baseRev = flag("--base") ?? git("rev-parse", `${added || "HEAD"}^`);
  const b = phase("base", baseRev);
  check(
    b.text.includes("Codex workspace sandbox is unavailable"),
    'on the base the output holds "Codex workspace sandbox is unavailable"',
  );
}
finish(failures.length === 0 ? "PASS" : "FAIL");
