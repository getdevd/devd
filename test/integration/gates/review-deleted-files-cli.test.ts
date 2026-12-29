import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_FAIL, EXIT_OK } from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { storeVerify } from "../../helpers/ship-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const WORKER = join(import.meta.dir, "review-cli.worker.ts");
const FILES = 3000;
/** The longest the one devd review process may take (codex is a stub). */
const DEVD_MS = 30_000;
/** A stub `codex` that keeps its stdin (the prompt) and answers PASS. */
const STUB = `#!/bin/sh
d="$CODEX_STUB_DIR"
cat > "$d/prompt"
cat "$d/out.jsonl"
`;
const PASS = [
  { type: "thread.started", thread_id: "stub" },
  { type: "turn.started" },
  {
    type: "item.completed",
    item: {
      id: "i0",
      type: "agent_message",
      text: JSON.stringify({ verdict: "PASS", findings: [] }),
    },
  },
  { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } },
]
  .map((e) => JSON.stringify(e))
  .join("\n");

/** The file's budget_s: one devd process plus the fixture, below the file budget of 130 s. */
const BUDGET_MS = 120_000;

test(
  "a branch that deletes 3,000 files reaches the model call and the prompt names each path",
  async () => {
    const base = lastingTempDir("devd-review-deleted-", () => {});
    const home = join(base, "home");
    const bin = join(base, "bin");
    const stubDir = join(base, "stub");
    mkdirSync(join(home, ".devd"), { recursive: true });
    mkdirSync(bin);
    mkdirSync(stubDir);
    writeFileSync(join(bin, "codex"), STUB);
    chmodSync(join(bin, "codex"), 0o755);
    writeFileSync(join(stubDir, "out.jsonl"), `${PASS}\n`);
    writeFileSync(
      join(home, ".devd", "config.json"),
      JSON.stringify({
        connections: {
          one: {
            kind: "linear",
            workspace: "personal",
            team: "A",
            api_key_env: "DEVD_TEST_KEY_ONE",
            states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
          },
        },
        projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
      }),
    );
    const start: Record<string, string> = { "keep.txt": "kept\n" };
    for (let i = 0; i < FILES; i++)
      start[`gen/f${i}.txt`] = `${"line of text ".repeat(4)}\n`.repeat(10);
    const repo = await GitRepo.create(start, join(base, "repo"));
    await repo.git(["checkout", "-q", "-b", "work"]);
    await repo.git(["rm", "-q", "-r", "gen"]);
    repo.write("added.txt", `${"a".repeat(79)}\n`.repeat(64));
    await repo.commitAll("drop gen");
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      storeVerify(
        opened.value,
        "A-1",
        {
          base: await repo.git(["rev-parse", "main"]),
          tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
        },
        true,
      );
    } finally {
      opened.value.close();
    }
    const res = await exec({
      cmd: process.execPath,
      args: [WORKER, "review", "--card", "A-1", "--project", "p1", "--json"],
      purpose: "test: devd review of a branch that deletes many files",
      timeoutMs: DEVD_MS,
      cwd: repo.dir,
      env: childEnv(home, {
        PATH: withPath(bin),
        DEVD_TEST_KEY_ONE: "sentinel-value-one",
        CODEX_STUB_DIR: stubDir,
        REVIEW_TEST_TITLE: "Drop gen",
        REVIEW_TEST_GOAL: "Remove the generated files.",
      }),
    });
    expect(res.stderr).not.toContain("split the change");
    expect(res.exitCode === EXIT_OK || res.exitCode === EXIT_FAIL).toBe(true);
    expect(readdirSync(stubDir)).toContain("prompt");
    const prompt = readFileSync(join(stubDir, "prompt"), "utf8");
    const missing: string[] = [];
    for (let i = 0; i < FILES; i++)
      if (!prompt.includes(`deleted file gen/f${i}.txt (10 lines)`)) missing.push(`gen/f${i}.txt`);
    expect(missing).toEqual([]);
  },
  BUDGET_MS,
);
