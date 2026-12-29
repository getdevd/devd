/**
 * The fixture `claude` and `codex` run with no GNU-only `date`, show a prompt a real tmux pane
 * reads, log each submitted line, and pass the Codex start checks with no account.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryLogger } from "../../../src/core/log.ts";
import { quotaResetOf } from "../../../src/gates/review/reviewer.ts";
import { trustedCodexHooks } from "../../../src/sessions/codex/hooks.ts";
import { paneState } from "../../../src/sessions/pane-text.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv } from "../../helpers/env.ts";
import { realClock } from "../../helpers/race.ts";
import { tempDir, tmuxTempDir } from "../../helpers/tmp.ts";

const SHIM = join(import.meta.dir, "../../fixtures/provider-shim");
const SYSTEM_PATH = "/usr/bin:/bin";

/** A scratch home with the two shims and a `date` that refuses each GNU-only option. */
function install() {
  const home = tempDir();
  mkdirSync(join(home, "bin"));
  mkdirSync(join(home, "shim"));
  for (const t of ["claude", "codex"]) {
    copyFileSync(join(SHIM, t), join(home, "bin", t));
    chmodSync(join(home, "bin", t), 0o755);
  }
  const strict = join(home, "strict");
  mkdirSync(strict);
  writeFileSync(
    join(strict, "date"),
    `#!/bin/sh
for a in "$@"; do
  case "$a" in
    -d* | -r* | --* | *%N* | *%-* | *%P* | *%3*) echo "date: GNU-only option $a" >&2; exit 1 ;;
  esac
done
exec /bin/date "$@"
`,
  );
  chmodSync(join(strict, "date"), 0o755);
  const path = `${join(home, "bin")}:${strict}:${SYSTEM_PATH}`;
  const control = (tool: string, text: string) =>
    writeFileSync(join(home, "shim", `control.${tool}`), `${text}\n`);
  const run = (tool: string, args: string[]) =>
    exec({
      cmd: join(home, "bin", tool),
      args,
      env: childEnv(home, { PATH: path }),
      // hygiene-allow real-deadline: the fixture script answers at once; an old script that loops ends the call.
      timeoutMs: 3_000,
      purpose: "test: fixture provider",
    });
  const calls = () =>
    readFileSync(join(home, "shim", "calls.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => l.split("\t"));
  return { home, path, control, run, calls };
}

/** Polls `read` until it returns a value that `done` accepts, or 8 seconds pass. */
async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
  let v = await read();
  for (let i = 0; i < 40 && !done(v); i++) {
    await realClock.sleep(200);
    v = await read();
  }
  return v;
}

describe("with a date that refuses every GNU-only option", () => {
  test("claude --print logs a time in ms and prints a limit text with the set reset", async () => {
    const s = install();
    s.control("claude", "print limit 90");
    const r = await s.run("claude", ["--print", "--output-format", "json"]);
    expect(r.exitCode).toBe(1);
    const now = realClock.now();
    const text: string = JSON.parse(r.stdout).result;
    const reset = quotaResetOf(text, new Date(now))?.getTime() ?? 0;
    expect(Math.abs(reset - now - 90 * 60_000)).toBeLessThan(120_000);
    const at = Number(s.calls()[0]?.[0]);
    expect(Math.abs(at - now)).toBeLessThan(10_000);
    expect(String(at)).toMatch(/^\d{13}$/);
  });

  test("codex exec logs a time in ms and prints a limit text with the set reset", async () => {
    const s = install();
    s.control("codex", "print limit 90");
    const r = await s.run("codex", ["exec", "--json", "-"]);
    expect(r.exitCode).toBe(1);
    const now = realClock.now();
    const reset = quotaResetOf(r.stderr, new Date(now))?.getTime() ?? 0;
    expect(Math.abs(reset - now - 90 * 60_000)).toBeLessThan(120_000);
    expect(s.calls()[0]?.[0]).toMatch(/^\d{13}$/);
  });
});

describe("a claude shim session in tmux", () => {
  test("reads as a prompt before and after the limit text and logs a submitted line", async () => {
    const s = install();
    s.control("claude", "session ok");
    const dir = tmuxDirOf();
    const tmux = (...args: string[]) =>
      exec({
        cmd: "tmux",
        args: ["-S", join(dir, "sock"), ...args],
        env: childEnv(s.home, { PATH: SYSTEM_PATH }),
        // hygiene-allow real-deadline: tmux answers at once.
        timeoutMs: 10_000,
        purpose: "test: tmux for the fixture claude",
      });
    const pane = async () => (await tmux("capture-pane", "-p", "-t", "shim")).stdout;
    let leader = "";
    try {
      await tmux(
        "new-session",
        "-d",
        "-s",
        "shim",
        "-x",
        "120",
        "-y",
        "30",
        `PATH='${s.path}' ${join(s.home, "bin", "claude")}`,
      );
      leader = (await tmux("display-message", "-p", "-t", "shim", "#{pane_pid}")).stdout.trim();
      const before = await until(pane, (t) => paneState(t) === "prompt");
      expect(paneState(before)).toBe("prompt");

      s.control("claude", "session pane-limit 60");
      const limited = await until(pane, (t) => t.includes("hit your limit"));
      expect(limited).toContain("hit your limit");
      expect(paneState(limited)).toBe("prompt");

      await tmux("send-keys", "-t", "shim", "go on please", "Enter");
      const read = () => {
        try {
          return s.calls().filter((c) => c[3] === "input");
        } catch {
          return [];
        }
      };
      let input = read();
      for (let i = 0; i < 40 && input.length === 0; i++) {
        await realClock.sleep(200);
        input = read();
      }
      expect(input).toHaveLength(1);
      expect(input[0]?.[4]).toBe("go on please");
      expect(paneState(await until(pane, (t) => paneState(t) === "prompt"))).toBe("prompt");
    } finally {
      await tmux("kill-server");
      // The pane process leads the process group of the shim and its children: wait until all have ended.
      const members = async () =>
        leader === ""
          ? ""
          : (
              await exec({
                cmd: "ps",
                args: ["-A", "-o", "pid=,pgid="],
                env: childEnv(s.home, { PATH: SYSTEM_PATH }),
                // hygiene-allow real-deadline: ps answers at once.
                timeoutMs: 10_000,
                purpose: "test: list the processes of the fixture session",
              })
            ).stdout
              .split("\n")
              .filter((l) => l.trim().split(/\s+/)[1] === leader)
              .join("\n");
      await until(members, (m) => m === "");
    }
  }, 30_000);
});

function tmuxDirOf(): string {
  return tmuxTempDir();
}

describe("a codex shim with no account", () => {
  test("answers sandbox with exit 0 and every devd hook is trusted", async () => {
    const s = install();
    const sandbox = await s.run("codex", ["sandbox", "-P", "x", "--", "/bin/sh", "-c", "true"]);
    expect(sandbox.exitCode).toBe(0);
    const codexHome = join(s.home, "codex-home");
    mkdirSync(codexHome);
    const trusted = await trustedCodexHooks(
      codexHome,
      s.home,
      { PATH: s.path, HOME: s.home, DEVD_HOME: s.home },
      { clock: realClock, logger: new MemoryLogger(realClock) },
    );
    expect(trusted).toBe(true);
  }, 20_000);
});
