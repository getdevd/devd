/** The real tick pass sends a refused Todo card to Backlog with its comment and no open blocker. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { openSessionDeps } from "../../../src/cli/sessions.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { admissionRefusalOf } from "../../../src/sessions/admit.ts";
import { runnerForPlatform } from "../../../src/sessions/macos/runner.ts";
import { trackerByKind } from "../../../src/trackers/file.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { childEnv } from "../../helpers/env.ts";
import { tempDir } from "../../helpers/tmp.ts";

const NOW = 1_800_000_000_000;

test("a refused Todo card goes to Backlog with one comment and no open blocker", async () => {
  const dir = tempDir("devd-reused-blocker-");
  const clock = new FakeClock(NOW);
  const env = childEnv(dir, {});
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
        { id: "s-back", name: "Backlog" },
        { id: "s-todo", name: "Todo" },
        { id: "s-prog", name: "In Progress" },
        { id: "s-review", name: "In Review" },
        { id: "s-done", name: "Done", type: "completed" },
      ],
      cards: [{ id: "R-1", title: "refused", state: "Todo", description: "## Goal\n\nx\n" }],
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
  try {
    // One pass reads the card, and the next one refuses it from the saved text.
    await tickPass(deps, loaded.value, life, main);
    const refusal = admissionRefusalOf(store, loaded.value, "p", "R-1");
    expect(refusal).not.toBeNull();
    if (refusal === null) return;
    // Back to Todo with an open blocker of the refusal's cause from before.
    const file = JSON.parse(readFileSync(trackerFile, "utf8"));
    file.cards[0].state = "Todo";
    file.cards[0].comments = [];
    writeFileSync(trackerFile, JSON.stringify(file));
    for (const b of store.listBlockers({ card: "R-1" }))
      store.closeBlocker(b.id, "reset", "tl-fix");
    store.setCardStage("R-1", "backlog", "todo", "operator", { connection: "c" });
    store.observeCardStage("R-1", "todo");
    clock.advance(60_000);
    await tickPass(deps, loaded.value, life, main);
    const after = JSON.parse(readFileSync(trackerFile, "utf8"));
    expect(after.cards[0].state).toBe("Backlog");
    expect(store.listBlockers({ card: "R-1" }).filter((b) => b.state !== "closed")).toEqual([]);
    const comments: string[] = after.cards[0].comments ?? [];
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain(refusal.detail.split("\n")[0] ?? "<none>");
  } finally {
    store.close();
  }
});
