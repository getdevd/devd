import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import type { RunOutput } from "../../../src/core/run.ts";
import { Store } from "../../../src/core/store.ts";
import { codexReviewerWith } from "../../../src/gates/review/codex.ts";
import { shellRead } from "../../../src/gates/review/codex-reads.ts";
import type { ReviewerFactory } from "../../../src/gates/review/reviewer.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { fakeSpecGit } from "../../helpers/fake-spec-git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

const nl = (o: unknown) => `${JSON.stringify(o)}\n`;
const wrap = (script: string) => `/bin/bash -lc '${script}'`;
const started = (command: string) =>
  nl({ type: "item.started", item: { type: "command_execution", command: wrap(command) } });

const REPLY = nl({
  type: "item.completed",
  item: {
    type: "agent_message",
    text: JSON.stringify({
      verdict: "PASS",
      review_text: "VERDICT: PASS",
      untagged_slow_criteria: [],
      real_run_criteria: [1],
      long_wait_criteria: [],
    }),
  },
});

/** `devd review spec` with a codex reviewer whose first command is `command`; the stored rounds. */
async function specReviewWith(command: string) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {} }),
  );
  const dir = checkoutDir();
  const draft = join(dir, "draft");
  writeFileSync(
    draft,
    "Search the repo.\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
  );
  const signals: string[] = [];
  const stdout = started(command) + REPLY;
  const clock = new FakeClock(1_000);
  const reviewer: ReviewerFactory = (rd) =>
    codexReviewerWith(
      (_req, d) => {
        d.onSpawn?.(4000);
        d.onStdout?.(stdout);
        return Promise.resolve(
          ok<RunOutput>({
            pid: 4000,
            exitCode: 0,
            signal: null,
            timedOut: false,
            stdout,
            stderr: "",
            truncated: false,
            durationMs: 0,
          }),
        );
      },
      { signal: (_p: number, s: string) => void signals.push(s), alive: () => false },
    )(rd);
  const { factory } = fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) });
  let out = "";
  let err = "";
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    which: () => null,
    tracker: factory,
    reviewer,
    verifyResults: storedVerifyResults,
    runner: () => {
      throw new Error("never starts a session");
    },
    git: gitRunner,
    specGitExec: fakeSpecGit({ [dir]: {} }).exec,
    codeHost: () => {
      throw new Error("never ships");
    },
    readStdin: async () => "",
  };
  const code = await main(["review", "spec", draft, "--card", "A-1"], deps);
  const store = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1));
  if (!store.ok) throw new Error("store");
  return { code, out, err, signals, rows: store.value.specReviewsForCard("A-1") };
}

describe("a case-insensitive search is a permitted read", () => {
  test("rg -n -i and grep -i are reads", () => {
    expect(shellRead(wrap("rg -n -i klaviyo ."))?.program).toBe("rg");
    expect(shellRead(wrap("grep -rni klaviyo ."))?.program).toBe("grep");
  });

  test("sed in place stays forbidden, even after the print script", () => {
    expect(shellRead(wrap("sed -i s/a/b/ a.ts"))).toBeNull();
    expect(shellRead(wrap("sed -n 1p -i a.ts"))).toBeNull();
    expect(shellRead(wrap("sed -n 1p --in-place a.ts"))).toBeNull();
  });

  test("a spec review that starts with rg -n -i stores its verdict", async () => {
    const r = await specReviewWith("rg -n -i term .");
    expect(r.err).not.toContain("forbidden tool call");
    expect(r.out.startsWith("VERDICT: PASS")).toBe(true);
    expect(r.rows).toHaveLength(1);
    expect(r.signals).toEqual([]);
  });

  test("a spec review whose command writes a file stores no verdict", async () => {
    const r = await specReviewWith("touch a.ts");
    expect(r.err).toContain("forbidden tool call");
    expect(r.rows).toHaveLength(0);
    expect(r.code).not.toBe(0);
    expect(r.signals[0]).toBe("SIGTERM");
  });
});
