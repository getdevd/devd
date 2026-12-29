import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { storeVerify } from "../../helpers/ship-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

const WORKER = join(import.meta.dir, "review-cli.worker.ts");

const CARD_TITLE = "Make add() add";
const CARD_GOAL = "add() returns the sum of its two arguments.";
const DEFECT_SUM = "export function add(a: number, b: number): number {\n  return a - b;\n}\n";

const FINDING = {
  severity: "major",
  file: "src/sum.ts",
  line: 2,
  problem: "add() subtracts b instead of adding it",
  fix: "return a + b",
  criterion_ref: null,
  decided_ref: null,
  prior_ref: null,
  caused_by_fix: false,
  unrequested_edit: false,
  evidence: null,
  also: [],
};

/** What the stub's turn.completed reports, and what devd must log for it. */
const STUB_USAGE = { input_tokens: 1200, cached_input_tokens: 300, output_tokens: 75 };
function stream(message: string): string {
  return [
    { type: "thread.started", thread_id: "stub-thread" },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: message } },
    { type: "turn.completed", usage: STUB_USAGE },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
}

const VALID_FAIL = stream(JSON.stringify({ verdict: "FAIL", findings: [FINDING] }));

/**
 * A stub `codex`: records argv, stdin, working directory and that directory's entries
 * under calls/<n>/, then prints out.jsonl and exits with the code in `exit`.
 */
const STUB = `#!/bin/sh
d="$CODEX_STUB_DIR"
n=$(($(ls "$d/calls" | wc -l) + 1))
c="$d/calls/$n"
mkdir -p "$c"
for a in "$@"; do printf '%s\\n' "$a"; done > "$c/argv"
cat > "$c/stdin"
pwd > "$c/cwd"
ls -A > "$c/listing"
cat "$d/out.jsonl"
exit "$(cat "$d/exit")"
`;

const VALID_PASS = stream(JSON.stringify({ verdict: "PASS", findings: [] }));

/** Each devd process may take this long (codex is a stub). */
const DEVD_MS = 8_000;
/** Longest chain of waits: one fixture script, three devd processes, cleanup. */
const GIT_MS = 10_000;
/** The deadline of the git child that changes the tree between the two review calls. */
const BUMP_MS = 5_000;
// Setup git, the tree change, three devd children and cleanup: 49 s, below the 50 s file budget.
const BUDGET_MS = GIT_MS + BUMP_MS + 3 * DEVD_MS + 10_000;

test(
  "devd metrics reports the stub reviewer's usage for two review calls",
  async () => {
    const base = lastingTempDir("devd-review-metrics-", () => {});
    const home = join(base, "home");
    const bin = join(base, "bin");
    const stubDir = join(base, "stub");
    mkdirSync(join(home, ".devd"), { recursive: true });
    mkdirSync(bin);
    mkdirSync(join(stubDir, "calls"), { recursive: true });
    writeFileSync(join(bin, "codex"), STUB);
    chmodSync(join(bin, "codex"), 0o755);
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
    const repoDir = join(base, "repo");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    const file = join(repoDir, "src", "sum.ts");
    writeFileSync(file, "export function add(a: number, b: number): number {\n  return 0;\n}\n");
    const script = [
      "git init -q -b main",
      "git add -A",
      "git commit -q -m base",
      "git checkout -q -b work",
      `printf '%s' "$DEFECT" > src/sum.ts`,
      "git commit -q -a -m 'implement add'",
      "git rev-parse main",
      "git rev-parse 'HEAD^{tree}'",
    ].join(" && ");
    const git = await exec({
      cmd: "sh",
      args: ["-c", script],
      purpose: "test: build the fixture repo",
      timeoutMs: GIT_MS,
      cwd: repoDir,
      env: childEnv(repoDir, { ...GIT_ENV, DEFECT: DEFECT_SUM }),
    });
    expect(git.exitCode).toBe(0);
    const [baseCommit = "", tree = ""] = git.stdout.trim().split("\n");
    const key = { base: baseCommit, tree };
    const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!opened.ok) throw new Error(opened.error.kind);
    try {
      opened.value.upsertCard({
        card_id: CardId.parse("A-1"),
        repo: "example-handle2/one",
        card_class: null,
        spawn_time: null,
        merge_time: null,
        wall_time_ms: null,
        input_tokens: 7000,
        cache_read_tokens: 300,
        cache_creation_tokens: 11,
        output_tokens: 13,
      });
      storeVerify(opened.value, "A-1", key, true);
    } finally {
      opened.value.close();
    }

    async function devd(args: readonly string[]) {
      return await exec({
        cmd: process.execPath,
        args: [WORKER, ...args],
        purpose: "test: devd in its own process",
        timeoutMs: DEVD_MS,
        cwd: repoDir,
        env: childEnv(home, {
          PATH: withPath(bin),
          DEVD_TEST_KEY_ONE: "sentinel-value-one",
          CODEX_STUB_DIR: stubDir,
          REVIEW_TEST_TITLE: CARD_TITLE,
          REVIEW_TEST_GOAL: CARD_GOAL,
        }),
      });
    }
    function stubAnswers(out: string) {
      writeFileSync(join(stubDir, "out.jsonl"), `${out}\n`);
      writeFileSync(join(stubDir, "exit"), "0");
    }

    stubAnswers(VALID_FAIL);
    await devd(["review", "--card", "A-1", "--project", "p1", "--json"]);
    // The second call needs a changed tree: a call on the tree of a FAIL round is refused.
    const moved = await exec({
      cmd: "sh",
      args: [
        "-c",
        "echo moved > moved.txt && git add -A && git commit -q -m moved && git rev-parse 'HEAD^{tree}'",
      ],
      purpose: "test: change the tree between two review calls",
      timeoutMs: BUMP_MS,
      cwd: repoDir,
      env: childEnv(repoDir, GIT_ENV),
    });
    expect(moved.exitCode).toBe(0);
    const again = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!again.ok) throw new Error(again.error.kind);
    try {
      storeVerify(again.value, "A-1", { base: baseCommit, tree: moved.stdout.trim() }, true);
    } finally {
      again.value.close();
    }
    stubAnswers(VALID_PASS);
    await devd(["review", "--card", "A-1", "--project", "p1", "--json"]);

    const res = await devd(["metrics", "--card", "A-1", "--json"]);
    const card = JSON.parse(res.stdout).cards[0];
    expect(card.review).toMatchObject({
      calls: 2,
      unmetered_calls: 0,
      input: 1800,
      cache_read: 600,
      cache_creation: 0,
      output: 150,
      total: 2550,
    });
    expect(card.tokens.total).toBe(7324);
    expect(card.all_tokens_total).toBe(7324 + 2550);
  },
  BUDGET_MS,
);
