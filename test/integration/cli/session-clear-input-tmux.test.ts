import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunDeps, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { createClaudeRunner } from "../../../src/sessions/claude/runner.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec, execHeld } from "../../helpers/cli.ts";
import { childEnv, realDeps, tool } from "../../helpers/env.ts";
import { serverAlive, waitServerGone } from "../../helpers/tell-pane-rig.ts";
import { tempDir, tmuxTempDir } from "../../helpers/tmp.ts";

/**
 * The longest one test can take, from its sequential deadlines: the socket wait 5 s; the
 * session start 5 s; the draft poll 5 s, with one capture of 5 s that may start before the
 * deadline and run past it; the command at the worst (a 2 s pane read, two 2 s key calls,
 * three 200 ms waits with a 2 s read each: 18.6 s); the final capture 5 s; cleanup (a
 * kill-server call 5 s and a 2 s server-exit check): 7 s. In all 50.6 s.
 */
const TEST_MS = 55_000;
const ID = "ci-1";
const SOCKET = `devd-${ID}`;
const RULE = "─".repeat(40);
const REAL = realDeps({}).clock;

/** A box with a three-line draft; two Escape keys in a row clear it, as Claude Code does. */
const SCRIPT = `RULE='${RULE}'
draw() { printf '\\033[2J\\033[H%s\\n' "$RULE"; printf '\\033[39m❯\\302\\240%s\\n' "$1"; shift; for l in "$@"; do printf '  %s\\n' "$l"; done; printf '%s\\n' "$RULE"; }
draw "first draft line" "second draft line" "third draft line"
esc=0
while IFS= read -rsn1 k; do
  if [ "$k" = $'\\033' ]; then esc=$((esc + 1)); else esc=0; fi
  if [ $esc -ge 2 ]; then draw ""; esc=0; fi
done
`;

test(
  "clear-input empties a three-line draft in a real pane",
  async () => {
    const dir = tempDir();
    const tmuxDir = tmuxTempDir();
    const script = join(dir, "box.sh");
    writeFileSync(script, SCRIPT);
    const env = childEnv(dir, { TMUX_TMPDIR: tmuxDir, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" });
    const tmux = (...args: string[]) =>
      exec({
        cmd: tool("tmux"),
        args: ["-L", SOCKET, ...args],
        purpose: "test: run tmux on the session's socket",
        // hygiene-allow real-deadline: a kill limit for a child that ends at once; it never fires.
        timeoutMs: 5_000,
        env,
      });
    const server = execHeld({
      cmd: tool("tmux"),
      args: ["-L", SOCKET, "-D"],
      purpose: "test: the tmux server of the test",
      // hygiene-allow real-deadline: a kill limit for the server; cleanup cancels it long before.
      timeoutMs: 120_000,
      env,
    });
    const capture = async () => (await tmux("capture-pane", "-p", "-J", "-t", SOCKET)).stdout;
    const cleanup = async (): Promise<string | null> => {
      await tmux("kill-server");
      await server.cancel();
      return await waitServerGone(server.pid(), serverAlive);
    };
    try {
      const socket = join(tmuxDir, `tmux-${process.getuid?.() ?? 0}`, SOCKET);
      // hygiene-allow real-deadline: a poll for the server's socket; it ends as soon as it is there.
      const by = REAL.now() + 5_000;
      while (!existsSync(socket) && REAL.now() < by) await REAL.sleep(20);
      if (!existsSync(socket)) throw new Error(`the tmux socket never appeared: ${socket}`);
      const started = await tmux("new-session", "-d", "-s", SOCKET, "--", tool("bash"), script);
      expect(started.exitCode).toBe(0);
      let shown = "";
      // hygiene-allow real-deadline: a poll of a real terminal; it ends as soon as the draft shows.
      const until = REAL.now() + 5_000;
      while (!shown.includes("third draft line") && REAL.now() < until) {
        await REAL.sleep(20);
        shown = await capture();
      }
      expect(shown).toContain("third draft line");

      const home = join(dir, "home");
      mkdirSync(join(home, ".devd"), { recursive: true });
      writeFileSync(
        join(home, ".devd", "config.json"),
        JSON.stringify({ claude_model: "claude-opus-5-5", machines: { hq: { slots: 4 } } }),
      );
      const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
      if (!store.ok) throw new Error(store.error.kind);
      store.value.insertSession({
        session_id: ID,
        name: "eng:A-1",
        role: "engineer",
        card_id: "A-1",
        project: null,
        machine: "hq",
        runtime: "claude",
        handle: "h",
        cwd: "/w",
        status: "running",
        started_at: 1_000,
      });
      store.value.close();
      const runner = createClaudeRunner({
        clock: REAL,
        logger: realDeps({}).logger,
        lockDir: join(home, "locks"),
        model: "m",
        env: { HOME: home, TMUX_TMPDIR: tmuxDir },
        exec: async (req: RunRequest, _deps: RunDeps) =>
          ok(
            await exec({
              ...req,
              cmd: req.cmd === "tmux" ? tool("tmux") : req.cmd,
              timeoutMs: Math.min(req.timeoutMs, 2_000),
              env,
            }),
          ),
      });
      let out = "";
      let errText = "";
      const deps: CliDeps = {
        clock: REAL,
        env: { HOME: home },
        cwd: "/nonexistent",
        out: (t) => {
          out += t;
        },
        err: (t) => {
          errText += t;
        },
        which: () => null,
        tracker: () => {
          throw new Error("no tracker");
        },
        reviewer: () => {
          throw new Error("no reviewer");
        },
        verifyResults: storedVerifyResults,
        runner: () => runner,
        git: gitRunner,
        codeHost: () => {
          throw new Error("no code host");
        },
        readStdin: async () => "",
      };
      const code = await main(["session", "clear-input", "eng:A-1"], deps);
      expect({ code, errText }).toEqual({ code: 0, errText: "" });
      expect(out).toContain("input cleared");
      const after = await capture();
      expect(after).not.toContain("draft line");
      expect(after.split(RULE)).toHaveLength(3);
    } catch (e) {
      await cleanup();
      throw e;
    }
    const gone = await cleanup();
    if (gone !== null) throw new Error(gone);
  },
  TEST_MS,
);
