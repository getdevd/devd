/**
 * The quality judge, and the spec review with codex, keep calling the reviewers with no checkout: the
 * claude and codex requests they make have origin/main's arguments, an empty temp directory
 * (codex holds only its schema file) and the inherited environment.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { MemoryLogger } from "../../../src/core/log.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput, RunRequest } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";
import type { ReviewerFactory, ReviewOptions } from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { claudeReviewerWith } from "../../../src/sessions/claude/reviewer.ts";
import { JUDGE_SCHEMA, judgeLanded } from "../../../src/ship/quality-judge.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeSpecGit } from "../../helpers/fake-spec-git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

type Seen = {
  readonly req: RunRequest;
  /** The names in the call's directory while the call ran. */
  readonly files: string[];
  readonly options: ReviewOptions | undefined;
};

const OUT: RunOutput = {
  pid: 1,
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  truncated: false,
  durationMs: 1,
};

/** The real claude and codex reviewers on a fake start, recording each request and its options. */
function recordingFactory(seen: Seen[]): ReviewerFactory {
  let options: ReviewOptions | undefined;
  const start = async (req: RunRequest) => {
    seen.push({
      req,
      files: readdirSync(req.cwd ?? "")
        .filter((f) => f !== ".devd-temp")
        .sort(),
      options,
    });
    return ok(OUT);
  };
  return (deps) => {
    const inner =
      deps.tool === "codex" ? codexReviewerWith(start)(deps) : claudeReviewerWith(start)(deps);
    return {
      ...inner,
      model: inner.model,
      review: (prompt, o) => {
        options = o;
        return inner.review(prompt, o);
      },
    };
  };
}

const claudeArgs = (schema: object) => [
  "--print",
  "--output-format",
  "json",
  "--no-session-persistence",
  "--tools",
  "",
  "--disable-slash-commands",
  "--strict-mcp-config",
  "--model",
  "m-1",
  "--json-schema",
  JSON.stringify(schema),
];

const codexArgs = (dir: string) => [
  "exec",
  "--json",
  "-s",
  "read-only",
  "--ephemeral",
  "--skip-git-repo-check",
  "-C",
  dir,
  "-m",
  "m-1",
  "--output-schema",
  join(dir, "schema.json"),
  "-",
];

/** Checks one recorded call: no checkout, origin/main's arguments, directory and environment. */
function expectUnchanged(call: Seen | undefined, tool: "claude" | "codex", schema: object) {
  if (call === undefined) throw new Error("no reviewer call");
  expect(call.options?.checkout).toBeUndefined();
  const dir = call.req.cwd ?? "";
  expect(dir).toContain("/.devd/tmp/review/");
  expect(existsSync(dir)).toBe(false);
  expect(call.req.env).toBeUndefined();
  expect(call.req.keepOutput).toBeUndefined();
  if (tool === "claude") {
    expect(call.req.cmd).toBe("claude");
    expect(call.files).toEqual([]);
    expect(call.req.args).toEqual(claudeArgs(schema));
  } else {
    expect(call.req.cmd).toBe("codex");
    expect(call.files).toEqual(["schema.json"]);
    expect(call.req.args).toEqual(codexArgs(dir));
  }
}

/** Runs `devd review spec` once with `tool` as the review tool. */
async function specReview(tool: "claude" | "codex") {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, review_tool: tool, review_model: "m-1" }),
  );
  const dir = checkoutDir();
  const spec = join(dir, "spec.md");
  writeFileSync(
    spec,
    "# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
  );
  const seen: Seen[] = [];
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  const deps: CliDeps = {
    clock: new FakeClock(1_000),
    env: { HOME: home },
    cwd: dir,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: factory,
    reviewer: recordingFactory(seen),
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("these tests never start a session");
    },
    git: gitRunner,
    specGitExec: fakeSpecGit({ [dir]: {} }).exec,
    codeHost: () => {
      throw new Error("these tests never ship");
    },
    readStdin: async () => "",
  };
  await main(["review", "spec", "--card", "A-1", spec], deps);
  return seen;
}

describe("callers other than devd review get no checkout", () => {
  const tools: readonly ("claude" | "codex")[] = ["claude", "codex"];
  for (const tool of tools) {
    // A spec review passes its repo checkout to a reviewer that reads one; both now do.
    test(`the spec review with ${tool}`, async () => {
      const seen = await specReview(tool);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.options?.checkout).toBeDefined();
    });

    test(`the quality judge with ${tool}`, async () => {
      const clock = new FakeClock(1_000);
      const store = Store.open(join(tempDir(), "devd.db"), clock);
      if (!store.ok) throw new Error("store");
      const seen: Seen[] = [];
      const reviewer = recordingFactory(seen)({
        clock,
        logger: new MemoryLogger(clock),
        model: "m-1",
        tool,
      });
      await judgeLanded(store.value, reviewer, { card: "A-1", cardText: "c", diff: "d" });
      store.value.close();
      expect(seen).toHaveLength(1);
      expectUnchanged(seen[0], tool, JUDGE_SCHEMA);
    });
  }
});
