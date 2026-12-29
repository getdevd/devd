/**
 * The context limit through the real `devd tick` binary, real tmux sessions and a fake agent, in
 * a temporary HOME: the session whose last turn is over the limit is ended, the one whose last
 * turn is under it runs on. Usage comes from each session's transcript file, as in production.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { CHILD_START_HEADROOM_MS } from "../../helpers/budget.ts";
import { buildHostBinary, exec } from "../../helpers/cli.ts";
import { pinnedHq } from "../../helpers/disk-guard.ts";
import { childEnv, wallSeconds, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const X = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f21";
const Y = "0b6c2a51-6d1e-4b8e-9a43-2f7c1d2e9f22";
const MIN = 60_000;
const CHILD_MS = CHILD_START_HEADROOM_MS;
// The longest chain of waits: two tmux starts (2 x 10 s), the usage read and the tick (2 x 10 s) and four tmux
// reads (4 x 10 s) = 80 s, plus 5 s of setup and binary lookup (85 s); the test limit adds 5 s for cleanup.
const TEST_MS = 90_000;
setDefaultTimeout(TEST_MS);

const home = tempDir();
const bin = join(home, "bin");
const env = childEnv(home, { PATH: withPath(bin) });
mkdirSync(bin);
mkdirSync(join(home, ".devd"));
// The user service manager of this host may not answer. The stand-in reports a unit as active
// while its tmux session exists, and ends the session on a stop.
writeFileSync(
  join(bin, "systemctl"),
  `#!/bin/sh
id=$(echo "$3" | sed 's/^devd-session-//')
if [ "$2" = "stop" ]; then tmux -L "devd-$id" kill-server; exit 0; fi
if tmux -L "devd-$id" has-session -t "devd-$id" 2>/dev/null; then echo active; exit 0; fi
echo inactive
exit 3
`,
);
chmodSync(join(bin, "systemctl"), 0o755);

const tmux = (id: string, ...args: string[]) =>
  exec({
    cmd: "tmux",
    args: ["-L", `devd-${id}`, ...args],
    purpose: "test: tmux",
    // hygiene-allow real-deadline: a real tmux child; the limit only stops a hang.
    timeoutMs: CHILD_MS,
    env,
  });
const alive = async (id: string) =>
  (await tmux(id, "has-session", "-t", `devd-${id}`)).exitCode === 0;

afterAll(async () => {
  for (const id of [X, Y]) await tmux(id, "kill-server");
});

/** A transcript line of one assistant turn that holds `tokens` tokens of context. */
const turnLine = (key: string, tokens: number, at: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: new Date(at).toISOString(),
    message: {
      id: key,
      model: "m",
      content: [],
      usage: {
        input_tokens: 1,
        cache_read_input_tokens: tokens,
        cache_creation_input_tokens: 0,
        output_tokens: 1,
      },
    },
  });

describe("the context limit through devd tick", () => {
  test("ends the session whose last turn is over the limit and leaves the other", async () => {
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        claude_model: "m",
        watchdog: { minutes: 0, idle_minutes: 0 },
        engineer: { max_context_tokens: 400_000 },
        machines: { hq: pinnedHq(2) },
        connections: {
          c: {
            kind: "linear",
            workspace: "w",
            team: "A",
            api_key_env: "NO_SUCH_KEY",
            states: {
              ready: "Todo",
              in_progress: "In Progress",
              in_review: "In Review",
              done: "Done",
            },
          },
        },
        projects: { p: { repo: home, connection: "c" } },
      }),
    );
    const now = wallSeconds() * 1000;
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(now));
    if (!opened.ok) throw new Error(opened.error.kind);
    const store = opened.value;
    const transcripts = join(home, ".claude", "projects", "w");
    mkdirSync(transcripts, { recursive: true });
    const sessions: [string, string, string[]][] = [
      [X, "C-1", [turnLine("x1", 450_000, now - MIN)]],
      [Y, "C-2", [turnLine("y1", 450_000, now - 5 * MIN), turnLine("y2", 35_000, now - MIN)]],
    ];
    for (const [id, card, lines] of sessions) {
      const started = await exec({
        cmd: "tmux",
        args: [
          "-L",
          `devd-${id}`,
          "new-session",
          "-d",
          "-s",
          `devd-${id}`,
          "--",
          "sh",
          "-c",
          "read _l",
        ],
        purpose: "test: start a tmux session for a fake agent",
        // hygiene-allow real-deadline: a real tmux child; the limit only stops a hang.
        timeoutMs: CHILD_MS,
        env,
      });
      expect(started.exitCode).toBe(0);
      writeFileSync(join(transcripts, `${id}.jsonl`), `${lines.join("\n")}\n`);
      store.insertSession(
        {
          session_id: id,
          name: `eng:${card}`,
          role: "engineer",
          card_id: card,
          project: "p",
          machine: "hq",
          runtime: "claude",
          handle: `devd-session-${id}`,
          cwd: home,
          status: "running",
          started_at: now - 60 * MIN,
        },
        { at: now - 60 * MIN },
      );
    }
    store.close();

    const devd = async (args: string[]) =>
      exec({
        cmd: await buildHostBinary(),
        args,
        purpose: "test: devd as a process on a scratch home",
        cwd: home,
        env,
        stdin: "",
        timeoutMs: CHILD_MS,
      });
    // `devd sessions` reads each transcript into the usage log; the tick reads that log.
    const read = await devd(["sessions"]);
    expect(read.exitCode, read.stderr).not.toBe(2);
    const res = await devd(["tick"]);
    // The tracker key is unset, so the tick reports a tracker error; the rule does not read it.
    expect(res.exitCode, res.stderr).not.toBe(2);

    expect(await alive(X)).toBe(false);
    expect(await alive(Y)).toBe(true);
    const after = Store.open(join(home, ".devd", "devd.db"), new FakeClock(now));
    if (!after.ok) throw new Error(after.error.kind);
    try {
      const s = after.value;
      expect(s.getSession(X)).toMatchObject({ status: "gone", exit_reason: "stop" });
      expect(s.getSession(Y)?.status).toBe("running");
      expect(s.eventsOfKind("session.stop-reason").map((e) => e.data.reason)).toEqual([
        "context limit",
      ]);
      expect(s.eventsOfKind("engineer.context-limit").map((e) => e.data.card)).toEqual(["C-1"]);
      const tl = s.messagesOf(["tl:p"]).filter((m) => m.text.includes("context limit"));
      expect(tl).toHaveLength(1);
      expect(tl[0]?.text).toContain("C-1");
      expect(tl[0]?.text).toMatch(/Split/);
      expect(tl[0]?.text).toMatch(/continue/);
    } finally {
      after.value.close();
    }
  });
});
