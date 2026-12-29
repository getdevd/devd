import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  EXIT_FAIL,
  EXIT_OK,
  EXIT_REVIEW_CAP_REACHED,
  EXIT_REVIEW_NO_VERDICT,
  EXIT_REVIEW_NO_VERDICT_LIMIT,
} from "../../../src/cli/deps.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { exec } from "../../helpers/cli.ts";
import { childEnv, withPath } from "../../helpers/env.ts";
import { GIT_MS, GitRepo } from "../../helpers/git-repo.ts";
import { storeVerify } from "../../helpers/ship-repo.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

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
const LOGGED_USAGE = {
  input_tokens: 900,
  cache_read_tokens: 300,
  cache_creation_tokens: 0,
  output_tokens: 75,
};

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
/** A fix caused it, so the scope freeze from review 3 on does not park it. */
const FIX_CAUSED_FAIL = stream(
  JSON.stringify({ verdict: "FAIL", findings: [{ ...FINDING, caused_by_fix: true }] }),
);
const VALID_PASS = stream(JSON.stringify({ verdict: "PASS", findings: [] }));
const INVALID = stream(JSON.stringify({ verdict: "MAYBE", findings: [] }));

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
ls -A | grep -v "^.devd-temp$" > "$c/listing"
env > "$c/env"
cat "$d/out.jsonl"
exit "$(cat "$d/exit")"
`;

/** The longest one devd review process may take (codex is a stub). */
const DEVD_MS = 30_000;
/** setup(): nine git commands (create: init, add, commit; checkout, add, commit; two rev-parse; worktree add). */
const SETUP_MS = 9 * GIT_MS;
/** The git children before each later call: add, commit and two rev-parse. */
const BUMP_MS = 4 * GIT_MS;
/** A test's total budget: setup, `calls` devd processes, the tree change before each later one, and cleanup. */
const budget = (calls: number) => SETUP_MS + calls * DEVD_MS + (calls - 1) * BUMP_MS + 10_000;

// The tests run at once: each one's directory is kept until the file ends.
const own = () => lastingTempDir("devd-review-process-", () => {});

async function setup() {
  const base = own();
  const home = join(base, "home");
  const bin = join(base, "bin");
  const stubDir = join(base, "stub");
  mkdirSync(join(home, ".devd"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(join(stubDir, "calls"), { recursive: true });
  writeFileSync(join(bin, "codex"), STUB);
  chmodSync(join(bin, "codex"), 0o755);
  const baseConfig = {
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
  };
  /** Rewrites the machine config; the next devd process reads it. */
  function setReviewModel(model: string | null) {
    const next = model === null ? baseConfig : { ...baseConfig, review_model: model };
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(next));
  }
  setReviewModel(null);
  const repo = await GitRepo.create(
    { "src/sum.ts": "export function add(a: number, b: number): number {\n  return 0;\n}\n" },
    join(base, "repo"),
  );
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("src/sum.ts", DEFECT_SUM);
  await repo.commitAll("implement add");
  // The card worktree `raise-cap` reads the branch diff from.
  await repo.git([
    "worktree",
    "add",
    "-q",
    "-b",
    "devd/A-1",
    join(repo.dir, ".devd", "worktrees", "A-1"),
    "main",
  ]);
  // The PASS `devd verify` result a review needs, for this base and tree.
  const key = {
    base: await repo.git(["rev-parse", "main"]),
    tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
  };
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
  if (!opened.ok) throw new Error(opened.error.kind);
  try {
    storeVerify(opened.value, "A-1", key, true);
  } finally {
    opened.value.close();
  }

  function stubAnswers(out: string, exit = 0) {
    writeFileSync(join(stubDir, "out.jsonl"), `${out}\n`);
    writeFileSync(join(stubDir, "exit"), String(exit));
  }
  stubAnswers(VALID_FAIL);

  async function devd(args: readonly string[]) {
    const res = await exec({
      cmd: process.execPath,
      args: [WORKER, ...args],
      purpose: "test: devd review in its own process",
      timeoutMs: DEVD_MS,
      cwd: repo.dir,
      env: childEnv(home, {
        PATH: withPath(bin),
        DEVD_TEST_KEY_ONE: "sentinel-value-one",
        CODEX_STUB_DIR: stubDir,
        REVIEW_TEST_TITLE: CARD_TITLE,
        REVIEW_TEST_GOAL: CARD_GOAL,
        UNRELATED_PARENT_VARIABLE: "leaked",
        REVIEW_TEST_ENV_DUMP: join(stubDir, "main-env.json"),
      }),
    });
    return { code: res.exitCode, out: res.stdout, err: res.stderr };
  }
  let reviewCalls = 0;
  const review = async () => {
    // A call on the tree of an earlier FAIL round is refused, so each later call commits a change.
    if (reviewCalls++ > 0) {
      // A change that touches the defect line, while there is one, so a delta review may block on it.
      const sum = readFileSync(join(repo.dir, "src/sum.ts"), "utf8");
      if (sum.includes("a - b;")) {
        repo.write("src/sum.ts", sum.replace(/a - b;.*/, `a - b; // ${reviewCalls}`));
      } else repo.write(`bump-${reviewCalls}.txt`, `${reviewCalls}\n`);
      await repo.commitAll(`change ${reviewCalls}`);
      const next = {
        base: await repo.git(["rev-parse", "main"]),
        tree: await repo.git(["rev-parse", "HEAD^{tree}"]),
      };
      const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
      if (!store.ok) throw new Error(store.error.kind);
      try {
        storeVerify(store.value, "A-1", next, true);
      } finally {
        store.value.close();
      }
    }
    return devd(["review", "--card", "A-1", "--project", "p1", "--json"]);
  };
  const raiseCap = () => devd(["review", "raise-cap", "A-1"]);

  function calls() {
    const dirs = readdirSync(join(stubDir, "calls")).sort((a, b) => Number(a) - Number(b));
    return dirs.map((n) => {
      const read = (f: string) => readFileSync(join(stubDir, "calls", n, f), "utf8");
      return {
        argv: read("argv").split("\n").slice(0, -1),
        stdin: read("stdin"),
        cwd: read("cwd").trim(),
        listing: read("listing"),
        env: read("env"),
      };
    });
  }
  function events(kind: string) {
    const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return store.value.listEvents().filter((e) => e.kind === kind);
    } finally {
      store.value.close();
    }
  }
  function budgetState() {
    const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock());
    if (!store.ok) throw new Error(store.error.kind);
    try {
      return store.value.reviewBudget("A-1");
    } finally {
      store.value.close();
    }
  }
  const mainEnv = () =>
    z
      .record(z.string(), z.string())
      .parse(JSON.parse(readFileSync(join(stubDir, "main-env.json"), "utf8")));
  return {
    repo,
    mainEnv,
    review,
    raiseCap,
    calls,
    events,
    stubAnswers,
    setReviewModel,
    budgetState,
  };
}

const Out = z.looseObject({ outcome: z.string() });
const json = (out: string) => Out.parse(JSON.parse(out));

describe.concurrent("the production Reviewer runs codex exec", () => {
  test(
    "once per call, with exec --json -s read-only, no resume, a fresh empty directory and the inline prompt",
    async () => {
      const t = await setup();
      const first = await t.review();
      expect(first.code).toBe(EXIT_FAIL);
      expect(json(first.out)).toMatchObject({ outcome: "verdict", verdict: "FAIL" });
      expect(t.calls()).toHaveLength(1);
      const second = await t.review();
      expect(second.code).toBe(EXIT_FAIL);

      const [a, b] = t.calls();
      expect(t.calls()).toHaveLength(2);
      for (const call of [a, b]) {
        if (call === undefined) throw new Error("missing call");
        expect(call.argv[0]).toBe("exec");
        expect(call.argv).toContain("--json");
        expect(call.argv.join(" ")).toContain("-s read-only");
        expect(call.argv).not.toContain("resume");
        expect(call.argv).toContain("--ephemeral");
        expect(call.listing.trim()).toBe("schema.json");
        expect(call.cwd).not.toBe(t.repo.dir);
        expect(existsSync(call.cwd)).toBe(false);
        expect(call.stdin).toContain("A-1");
        expect(call.stdin).toContain(CARD_TITLE);
        expect(call.stdin).toContain(CARD_GOAL);
        expect(call.stdin).toContain("+  return a - b;");
        expect(call.stdin).toContain("  return a - b;");
      }
      expect(a?.cwd).not.toBe(b?.cwd);
    },
    budget(2),
  );

  test(
    "the logged token usage is the stub's turn.completed numbers, input without cached input",
    async () => {
      const t = await setup();
      await t.review();
      const [call] = t.events("review.call");
      expect(call?.data).toMatchObject({ card: "A-1", round: 1, outcome: "FAIL", ...LOGGED_USAGE });
      expect(call?.data.duration_ms).toBeGreaterThanOrEqual(0);
    },
    budget(1),
  );
});

describe.concurrent("the codex child gets an explicit environment", () => {
  test(
    "it sees what the worker needs and not an unrelated variable of the parent",
    async () => {
      const t = await setup();
      const res = await t.review();
      expect(res.code).toBe(EXIT_FAIL);
      const [call] = t.calls();
      const lines = (call?.env ?? "").split("\n");
      expect(lines.some((l) => l.startsWith("PATH="))).toBe(true);
      expect(lines.some((l) => l.startsWith("CODEX_STUB_DIR="))).toBe(true);
      expect(lines.some((l) => l.startsWith("DEVD_TEST_KEY_ONE="))).toBe(false);
      expect(lines.some((l) => l.startsWith("UNRELATED_PARENT_VARIABLE="))).toBe(false);
      const main = t.mainEnv();
      expect(main.UNRELATED_PARENT_VARIABLE).toBeUndefined();
      expect(main.DEVD_TEST_KEY_ONE).toBe("sentinel-value-one");
      expect(main.PATH).toBeDefined();
      expect(main.HOME).toBeDefined();
      expect(main.CODEX_STUB_DIR).toBeDefined();
    },
    budget(1),
  );
});

describe.concurrent("the reviewer model setting reaches codex and the log", () => {
  test(
    "a name goes as -m before the final -; latest passes no -m; a config edit applies to the next call",
    async () => {
      const t = await setup();
      const base = [
        "exec",
        "--json",
        "-s",
        "read-only",
        "--ephemeral",
        "--skip-git-repo-check",
        "-C",
      ];
      await t.review();
      t.setReviewModel("other-model");
      await t.review();
      t.setReviewModel("latest");
      await t.review();
      const [a, b, c] = t.calls().map((call) => call.argv);
      // The -C directory is the argument after the base; the rest follows it.
      for (const argv of [a, b, c]) expect(argv?.slice(0, base.length)).toEqual(base);
      // The schema file comes before the final -.
      const tail = (argv: string[] | undefined) => {
        const rest = argv?.slice(base.length + 1) ?? [];
        expect(rest.at(-3)).toBe("--output-schema");
        return [...rest.slice(0, -3), rest.at(-1)];
      };
      expect(tail(a)).toEqual(["-"]);
      expect(tail(b)).toEqual(["-m", "other-model", "-"]);
      expect(tail(c)).toEqual(["-"]);
      expect(a).not.toContain("-m");
      expect(c).not.toContain("-m");
      expect(t.events("review.call").map((e) => e.data.model)).toEqual([
        "latest",
        "other-model",
        "latest",
      ]);
    },
    budget(3),
  );
});

describe.concurrent("a failed codex call still logs its token usage", () => {
  test(
    "turn.completed followed by a nonzero exit is a no-verdict call logged with the stub's usage",
    async () => {
      const t = await setup();
      const events = [
        { type: "thread.started", thread_id: "stub-thread" },
        { type: "turn.started" },
      ];
      const partial = [...events, { type: "turn.completed", usage: STUB_USAGE }];
      t.stubAnswers(partial.map((e) => JSON.stringify(e)).join("\n"), 1);
      const res = await t.review();
      expect(res.code).toBe(EXIT_REVIEW_NO_VERDICT);
      const [call] = t.events("review.call");
      expect(call?.data).toMatchObject({
        card: "A-1",
        round: 1,
        outcome: "no-verdict",
        reason: "process-failed: exit code 1",
        ...LOGGED_USAGE,
      });
    },
    budget(1),
  );
});

describe.concurrent("caps persist across devd review processes", () => {
  test(
    "nine fix rounds, the tenth refused; each raise-cap adds three rounds and repeats",
    async () => {
      const t = await setup();
      t.stubAnswers(FIX_CAUSED_FAIL);
      for (let round = 1; round <= 9; round++) {
        const res = await t.review();
        expect(res.code).toBe(EXIT_FAIL);
        expect(json(res.out)).toMatchObject({ outcome: "verdict", round });
      }
      const refused = await t.review();
      expect(refused.code).toBe(EXIT_REVIEW_CAP_REACHED);
      expect(json(refused.out)).toMatchObject({ outcome: "refused", reason: "cap-reached" });
      expect((await t.raiseCap()).code).toBe(EXIT_OK);
      const extra = await t.review();
      expect(extra.code).toBe(EXIT_FAIL);
      expect(json(extra.out)).toMatchObject({ outcome: "verdict", round: 10 });
      const again = await t.raiseCap();
      expect(again.code).toBe(EXIT_OK);
      expect(again.out).toContain("to 15 fix rounds");
      expect(json((await t.review()).out)).toMatchObject({ outcome: "verdict", round: 11 });
      expect(t.calls()).toHaveLength(11);
    },
    budget(14),
  );

  test(
    "two no-verdict calls then an explicit PASS retain round accounting",
    async () => {
      const t = await setup();
      t.stubAnswers(INVALID);
      for (let attempt = 1; attempt <= 2; attempt++) {
        const result = await t.review();
        expect(result.code).toBe(EXIT_REVIEW_NO_VERDICT);
        expect(json(result.out)).toMatchObject({ outcome: "no-verdict", attempt, limit: 3 });
        expect(result.out).not.toContain('"PASS"');
        expect(t.budgetState().no_verdict_attempts).toBe(attempt);
        expect(t.budgetState().rounds_used).toBe(0);
      }
      t.stubAnswers(VALID_PASS);
      const result = await t.review();
      expect(result.code).toBe(EXIT_OK);
      expect(json(result.out)).toMatchObject({ outcome: "verdict", verdict: "PASS" });
      expect(t.calls()).toHaveLength(3);
    },
    budget(3),
  );

  test(
    "three attempts without a verdict are counted across processes; the fourth is refused and raise-cap does not reset it",
    async () => {
      const t = await setup();
      t.stubAnswers(INVALID);
      const first = await t.review();
      expect(first.code).toBe(EXIT_REVIEW_NO_VERDICT);
      expect(json(first.out)).toMatchObject({ outcome: "no-verdict", attempt: 1, limit: 3 });
      expect(first.out).not.toContain('"PASS"');
      t.stubAnswers("", 1);
      const second = await t.review();
      expect(second.code).toBe(EXIT_REVIEW_NO_VERDICT);
      expect(json(second.out)).toMatchObject({ outcome: "no-verdict", attempt: 2, limit: 3 });
      expect(second.out).not.toContain('"PASS"');
      t.stubAnswers(stream("no JSON here"));
      const third = await t.review();
      expect(third.code).toBe(EXIT_REVIEW_NO_VERDICT);
      expect(json(third.out)).toMatchObject({ outcome: "no-verdict", attempt: 3, limit: 3 });
      expect(third.out).not.toContain('"PASS"');
      expect(t.budgetState().no_verdict_attempts).toBe(3);
      expect(t.budgetState().rounds_used).toBe(0);
      t.stubAnswers(VALID_FAIL);
      const refused = await t.review();
      expect(refused.code).toBe(EXIT_REVIEW_NO_VERDICT_LIMIT);
      expect(json(refused.out)).toMatchObject({ outcome: "refused", reason: "no-verdict-limit" });
      expect((await t.raiseCap()).code).toBe(EXIT_OK);
      const still = await t.review();
      expect(still.code).toBe(EXIT_REVIEW_NO_VERDICT_LIMIT);
      expect(t.calls()).toHaveLength(3);
    },
    budget(6),
  );
});
