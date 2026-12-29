// Real run: devd types `audit loop` into a chief of staff whose session has a display name.
//
// usage: bun scripts/named-pane-wake-check.ts --out DIR [--installed]
//
// For each name (Dave, Ops desk 7) it makes a scratch devd home of a one-machine install, starts
// the chief of staff (`em`) with the real `claude` and the model claude-haiku-5-5, and waits for
// its input box. It stores an ask to `tl:proj`. A real `devd poll` pass then types `audit loop`:
// the store must hold a `cos.loop` event that names the ask. One trial for each name.
// With a build of the base commit (--base, default: the parent of the commit that added this
// script) and the name Dave, the store must hold no such event.
// Cost: one real turn costs about USD 0.005 (measured 2026-12-29). The script counts the turns in
// the transcripts, prints the cost, and stops at USD 0.50 in total.
//
// --installed: the same steps with the installed `devd` only, no base run. It ends with
// RESULT: CANNOT JUDGE when the release of the installed `devd` does not hold the head commit of
// this checkout, and it prints the version. It reads and writes only its scratch folder.
//
// The last line is RESULT: PASS, RESULT: FAIL or RESULT: CANNOT JUDGE. Exit: 0, 1, 2.
// biome-ignore lint/style/noRestrictedImports: a check script must run git and the built devd itself.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { systemClock } from "../src/core/clock.ts";
import { Store } from "../src/core/store.ts";
import { paneState, promptInput } from "../src/sessions/pane-text.ts";

const here = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i < 0 ? undefined : argv[i + 1];
};
const outArg = flag("--out");
if (outArg === undefined) {
  console.error("usage: bun scripts/named-pane-wake-check.ts --out DIR [--installed]");
  process.exit(2);
}
const out = resolve(outArg);
const installed = argv.includes("--installed");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const lines: string[] = [];
const say = (s: string): void => {
  lines.push(s);
  console.log(s);
};
const failures: string[] = [];
const check = (ok: boolean, what: string): boolean => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
  return ok;
};
const TURN_USD = 0.005;
const LIMIT_USD = 0.5;
let turns = 0; // turns of the finished trials
let liveHome = ""; // scratch home of the running trial, "" between trials
/** Turns of the finished trials plus the turns the running trial holds now. */
const spentTurns = (): number => turns + (liveHome === "" ? 0 : countTurns(liveHome));
class BudgetStop extends Error {}
/** Stops the trial before more work when one more turn could pass the limit. */
function guard(): void {
  if ((spentTurns() + 1) * TURN_USD > LIMIT_USD) throw new BudgetStop("the cost limit is reached");
}
const cost = (): string => (spentTurns() * TURN_USD).toFixed(3);
const DEADLINE = systemClock.now() + 1_500_000;

function finish(result: "PASS" | "FAIL" | "CANNOT JUDGE"): never {
  say(`cost: ${spentTurns()} real turns, USD ${cost()} (limit USD ${LIMIT_USD.toFixed(2)})`);
  if (result === "PASS" && spentTurns() * TURN_USD > LIMIT_USD) result = "FAIL";
  say(`RESULT: ${result}`);
  writeFileSync(join(out, "report.txt"), `${lines.join("\n")}\n`);
  process.exit(result === "PASS" ? 0 : result === "FAIL" ? 1 : 2);
}

const sh = (
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; seconds?: number; plain?: boolean } = {},
) => {
  const left = Math.floor((DEADLINE - systemClock.now()) / 1000) - 5;
  if (left < 1) {
    say("the run passed its deadline");
    finish("FAIL");
  }
  const r = spawnSync("timeout", ["-k", "5", String(Math.min(o.seconds ?? 120, left)), ...cmd], {
    cwd: o.cwd ?? here,
    env: o.plain === true ? { ...process.env, ...o.env } : { ...o.env },
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
};
const git = (cwd: string, ...args: string[]): string => {
  const r = sh(["git", "-C", cwd, ...args], {
    plain: true,
    env: {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out;
};

/** Builds the CLI of this tree, or of the commit `base`, into `dir/bin`. */
function build(dir: string, base: string | undefined): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  let src = here;
  if (base !== undefined) {
    src = join(dir, "base-src");
    git(here, "worktree", "add", "--detach", src, base);
    symlinkSync(join(here, "node_modules"), join(src, "node_modules"));
  }
  const r = sh(["bash", join(here, "scripts", "build-binary.sh"), join(bin, "devd")], {
    cwd: src,
    seconds: 300,
    plain: true,
  });
  if (base !== undefined) git(here, "worktree", "remove", "--force", src);
  if (r.code !== 0) {
    say(`cannot build the CLI: ${r.err.slice(0, 300)}`);
    finish("FAIL");
  }
  return bin;
}

function installedHeld(): boolean {
  const shown = sh(["devd", "--version"], { seconds: 60, plain: true });
  const version = shown.code === 0 ? (shown.out.split(/\s+/)[0] ?? "") : "";
  const commit = git(here, "rev-parse", "HEAD");
  say(`installed devd: ${version === "" ? "unknown" : version}; checkout commit: ${commit}`);
  if (version === "") return false;
  const tag = `refs/tags/v${version}`;
  const held = sh(["git", "-C", here, "merge-base", "--is-ancestor", commit, tag], { plain: true });
  say(`the release v${version} ${held.code === 0 ? "holds" : "does not hold"} the commit`);
  return held.code === 0;
}

/**
 * The folder of the real `claude`. A shim of a tool manager (mise) needs the real HOME, which the
 * scratch run does not have, so the real file is found here with the caller's own environment.
 */
function claudeFolder(): string {
  const which = sh(["mise", "which", "claude"], { plain: true, seconds: 30 });
  if (which.code === 0 && which.out !== "") return dirname(which.out);
  const found = sh(["bash", "-c", "command -v claude"], { plain: true, seconds: 30 });
  return found.code === 0 && found.out !== "" ? dirname(realpathSync(found.out)) : "";
}

const until = async (ok: () => boolean, seconds: number): Promise<boolean> => {
  const end = systemClock.now() + seconds * 1000;
  while (systemClock.now() < end) {
    guard();
    if (ok()) return true;
    await systemClock.sleep(1000);
  }
  return false;
};

/** A scratch home of a one-machine install: no `machines` and no `hq` in its config. */
function seed(root: string, name: string): { home: string; userHome: string } {
  const userHome = join(root, "home");
  const home = join(root, "devd");
  const repo = join(root, "repo");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "base");
  const tracker = join(root, "tracker.json");
  const states = {
    backlog: "Backlog",
    ready: "Todo",
    in_progress: "In Progress",
    in_review: "In Review",
    done: "Done",
  };
  writeFileSync(
    tracker,
    JSON.stringify({
      states: ["Backlog", "Todo", "In Progress", "In Review", "Done"].map((n, i) => ({
        id: `s${i}`,
        name: n,
      })),
      projects: [{ id: "pp1", name: "proj" }],
      cards: [],
    }),
  );
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      connections: { local: { kind: "file", file: tracker, states } },
      projects: { proj: { repo, connection: "local", teams: ["CHK"] } },
      claude_model: "claude-haiku-5-5",
      chief_of_staff: { display_name: name },
      operator: { enabled: true },
    }),
  );
  // The proof home uses the login of the real Claude by a link; the file is never read or printed.
  mkdirSync(join(userHome, ".claude"), { recursive: true });
  writeFileSync(
    join(userHome, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, theme: "dark" }),
  );
  writeFileSync(
    join(userHome, ".claude", "settings.json"),
    JSON.stringify({ skipDangerousModePermissionPrompt: true }),
  );
  const login = join(process.env.HOME ?? "", ".claude", ".credentials.json");
  if (existsSync(login)) symlinkSync(login, join(userHome, ".claude", ".credentials.json"));
  return { home, userHome };
}

const Line = z.object({ type: z.string() });
/** How many assistant turns the transcripts of the scratch home hold. */
function countTurns(userHome: string): number {
  const root = join(userHome, ".claude", "projects");
  if (!existsSync(root)) return 0;
  let n = 0;
  for (const f of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!f.endsWith(".jsonl")) continue;
    for (const l of readFileSync(join(root, f), "utf8").split("\n")) {
      try {
        if (Line.parse(JSON.parse(l)).type === "assistant") n += 1;
      } catch {
        // Not a transcript line.
      }
    }
  }
  return n;
}

const SessionRow = z.object({ session_id: z.string() });

/** One trial: the real chief of staff under `name`, one ask, one real poll pass. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one straight run of real steps and checks.
async function trial(tag: string, name: string, bin: string, expectWake: boolean): Promise<void> {
  say(`--- ${tag}: name ${JSON.stringify(name)}, devd ${bin === "" ? "(installed)" : bin}`);
  const root = join(out, tag);
  const { home, userHome } = seed(root, name);
  liveHome = userHome;
  const env = {
    PATH: `${bin === "" ? "" : `${bin}:`}${claudeFolder()}:${process.env.PATH ?? ""}`,
    HOME: userHome,
    DEVD_HOME: home,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "",
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
  };
  const devd = (args: string[], extra: Record<string, string> = {}) =>
    sh(["devd", ...args], { env: { ...env, ...extra } });
  let id = "";
  const pane = (): string =>
    sh(["tmux", "-L", `devd-${id}`, "capture-pane", "-e", "-p", "-t", `devd-${id}`], { env }).out;
  try {
    guard();
    const spawned = devd([
      "spawn",
      "em",
      "--prompt",
      "This is a proof run. Reply with exactly the word PONG and do nothing else.",
    ]);
    check(spawned.code === 0, `spawn em exits ${spawned.code}`);
    const db = Store.open(join(home, "devd.db"), systemClock);
    if (!db.ok) {
      check(false, "the store opens");
      return;
    }
    const row = db.value.listSessions().at(-1);
    db.value.close();
    id = SessionRow.parse({ session_id: row?.session_id }).session_id;
    const idle = await until(() => paneState(pane()) === "prompt" && pane().includes("PONG"), 240);
    const shown = pane();
    writeFileSync(join(root, "pane.txt"), shown);
    check(idle, "the real claude answered and shows an input box");
    const nameLine = shown.split("\n").find((l) => l.includes(name)) ?? "";
    check(nameLine !== "", `the screen shows the name ${JSON.stringify(name)}: ${nameLine.trim()}`);
    say(`the box holds: ${JSON.stringify(promptInput(shown))}`);
    guard();
    const ask = devd(["ask", "tl:proj", `proof ask for ${name}: reply PONG`], {
      DEVD_ROLE: "engineer",
    });
    const askId = Number(ask.out.match(/\d+/)?.[0]);
    check(
      ask.code === 0 && Number.isInteger(askId),
      `the ask is stored (exit ${ask.code}, id ${askId})`,
    );
    guard();
    const poll = devd(["poll"]);
    check(poll.code === 0, `devd poll exits ${poll.code}`);
    const events = Store.open(join(home, "devd.db"), systemClock);
    if (!events.ok) {
      check(false, "the store opens after the poll");
      return;
    }
    const loop = events.value.newestEventOfKind("cos.loop");
    events.value.close();
    say(`the newest cos.loop event: ${JSON.stringify(loop?.data ?? null)}`);
    if (expectWake) {
      const cursor = loop?.data.message;
      check(
        typeof cursor === "number" && cursor >= askId,
        `the cos.loop event covers the ask (cursor ${cursor}, ask ${askId})`,
      );
      const typed = await until(() => pane().includes("audit loop"), 20);
      check(typed, "the screen shows the typed `audit loop`");
    } else {
      check(loop === null, "the base build stores no cos.loop event");
    }
  } catch (e) {
    if (!(e instanceof BudgetStop)) throw e;
    check(false, `${e.message}: USD ${LIMIT_USD.toFixed(2)} stops the trial`);
  } finally {
    if (id !== "") sh(["tmux", "-L", `devd-${id}`, "kill-server"], { env });
    devd(["stop", "em"]);
    const left = countTurns(userHome);
    liveHome = "";
    turns += left;
    if (left > 0) say(`transcript turns of this trial: ${left}`);
  }
}

const names = ["Dave", "Ops desk 7"];
if (installed) {
  if (!installedHeld()) {
    say("the release of the installed devd does not hold the head commit of this checkout");
    finish("CANNOT JUDGE");
  }
  for (const n of names) await trial(`installed-${names.indexOf(n)}`, n, "", true);
} else {
  const bin = build(join(out, "this"), undefined);
  for (const n of names) await trial(`this-${names.indexOf(n)}`, n, bin, true);
  const added = git(
    here,
    "log",
    "--diff-filter=A",
    "--format=%H",
    "--",
    "scripts/named-pane-wake-check.ts",
  )
    .split("\n")
    .at(-1);
  const base = flag("--base") ?? git(here, "rev-parse", `${added || "HEAD"}^`);
  const old = build(join(out, "base"), base);
  await trial("base-0", "Dave", old, false);
}
finish(failures.length === 0 ? "PASS" : "FAIL");
