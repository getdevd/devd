/** The real tick pass keeps the running session of a card that was moved out of Done. */
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { runnerForPlatform } from "../../../src/sessions/macos/runner.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;
const CHILD_MS = 5_000;
const SHA = "c1".padEnd(40, "0");

test("a reopened card keeps its running session through a real tick pass", async () => {
  const dir = tempDir("devd-reopened-");
  const clock = new FakeClock(NOW);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // The user service manager of this host may not answer: the stand-in reports a unit as
  // active while its tmux session exists.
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
  const env = childEnv(dir, { PATH: withPath(bin) });
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const home = join(dir, ".devd");
  mkdirSync(home, { recursive: true });
  const trackerFile = join(dir, "tracker.json");
  writeFileSync(
    trackerFile,
    JSON.stringify({
      id_prefix: "R",
      states: [
        { id: "s-todo", name: "Todo" },
        { id: "s-prog", name: "In Progress" },
        { id: "s-review", name: "In Review" },
        { id: "s-done", name: "Done", type: "completed" },
      ],
      cards: [{ id: "R-1", title: "reopened", state: "Todo", description: "x" }],
    }),
  );
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      projects: { p: { repo, connection: "c", teams: ["R"] } },
      machines: { hq: { slots: 4 } },
      claude_model: "m",
      connections: {
        c: {
          kind: "file",
          file: trackerFile,
          states: {
            ready: "Todo",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
          },
        },
      },
    }),
  );
  const loaded = loadConfig(join(home, "config.json"));
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.error));
  const deps: CliDeps = {
    clock,
    env,
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: trackerByKind(() => {
      throw new Error("never");
    }, clock),
    reviewer: () => {
      throw new Error("never");
    },
    verifyResults: storedVerifyResults,
    runner: runnerForPlatform(process.platform),
    git: gitRunner,
    codeHost: () => {
      throw new Error("never");
    },
    readStdin: async () => "",
  };
  const opened = openSessionDeps(deps, "tick");
  if (!opened.ok) throw new Error(opened.error);
  const life = opened.value;
  const { store } = life;
  const id = randomUUID();
  const tmux = (...args: string[]) =>
    exec({
      cmd: "tmux",
      args: ["-L", `devd-${id}`, ...args],
      purpose: "test: tmux",
      // hygiene-allow real-deadline: a real tmux child; the limit only stops a hang.
      timeoutMs: CHILD_MS,
      env,
    });
  try {
    // A real process that sleeps stands in for the Engineer's model CLI.
    const made = await tmux(
      "new-session",
      "-d",
      "-s",
      `devd-${id}`,
      "-c",
      repo,
      "--",
      "sleep",
      "600",
    );
    expect(made.exitCode, made.stderr).toBe(0);
    store.insertSession({
      session_id: id,
      name: "eng:R-1",
      role: "engineer",
      card_id: "R-1",
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: `devd-session-${id}`,
      cwd: repo,
      status: "running",
      // The new session starts after the old landing, as a session of a reopened card does.
      started_at: NOW + 5_000,
    });
    store.recordLanding(CardId.parse("R-1"), SHA);
    store.appendEvent("card.landed", { card: "R-1", connection: "c" });
    store.appendEvent("card.done", { card: "R-1" });
    store.recordPmvVerdict(
      {
        card_id: CardId.parse("R-1"),
        commit_sha: SHA,
        verdict: "PASS",
        criteria: JSON.stringify([{ n: 1, verdict: "PASS", evidence: "e" }]),
      },
      { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
    );
    // The card was finished (closeout posted), then moved out of Done by the tick.
    expect(store.claimCloseout("R-1", "c", "What: x. Why: y. How: z. Next: none.")).toBe("claimed");
    store.markCloseoutPosted("R-1", "c");
    store.appendEvent("card.finished", { card: "R-1", connection: "c", commit: SHA });
    clock.advance(1_000);
    store.appendEvent("card.symptom-checked", { card: "R-1", result: "not-fell" });
    store.appendEvent("card.moved", {
      card: "R-1",
      from: "done",
      to: "todo",
      state: "todo",
      cause: "symptom-unfallen",
    });
    clock.advance(60_000);
    await tickPass(deps, loaded.value, life, main);
    expect(store.cardEvents("R-1").filter((e) => e.kind === "card.ended")).toHaveLength(0);
    expect(store.getSession(id)?.state).toBe("running");
    // The real process is still alive.
    expect((await tmux("has-session", "-t", `devd-${id}`)).exitCode).toBe(0);
  } finally {
    store.close();
    await tmux("kill-server");
  }
});
