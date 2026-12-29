/**
 * The table in docs/outcome-events.md names an event kind and a writer for each outcome.
 * Each outcome runs through its real command here, and the event log must show the kind
 * with that writer.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { VerifyResult } from "../../../src/verify/verify.ts";
import { budget } from "../../helpers/budget.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { GitRepo } from "../../helpers/git-repo.ts";
import { homeWith } from "../../helpers/hq-world.ts";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// One review call reads the key (3 git children) and the change (about 9); setup is about 6.
setDefaultTimeout(budget({ git: 25 }));

const CARD = "A-1";
const CONFIG = {
  connections: {
    one: {
      kind: "linear",
      workspace: "personal",
      team: "A",
      api_key_env: "DEVD_TEST_KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { p1: { repo: "/r/example-handle2/one", connection: "one" } },
};
const FAIL = JSON.stringify({
  verdict: "FAIL",
  findings: [
    {
      severity: "blocker",
      file: "src/sum.ts",
      line: 2,
      problem: "wrong sum",
      fix: "change it",
      criterion_ref: "C1",
      decided_ref: null,
      prior_ref: null,
      caused_by_fix: false,
      unrequested_edit: false,
      evidence: null,
      also: [],
    },
  ],
});

type Row = { outcome: string; kind: string; writer: string };

/** The rows of the first table of the doc: outcome, event kind and writer. */
function docTable(): Row[] {
  const text = readFileSync(join(REPO_ROOT, "docs", "outcome-events.md"), "utf8");
  return text
    .split("\n")
    .filter((l) => l.startsWith("|"))
    .slice(2)
    .map((l) => l.split("|").map((c) => c.trim().replaceAll("`", "")))
    .map((c) => ({ outcome: c[1] ?? "", kind: c[2] ?? "", writer: c[3] ?? "" }));
}

async function reviewRig() {
  const repo = await GitRepo.create(
    { "src/sum.ts": "export const add = (a: number, b: number) => 0;\n" },
    lastingTempDir("devd-outcome-", () => {}),
  );
  await repo.git(["checkout", "-q", "-b", "work"]);
  repo.write("src/sum.ts", "export const add = (a: number, b: number) => a + b;\n");
  await repo.commitAll("implement add");
  const clock = new FakeClock(1_000);
  const home = homeWith(CONFIG);
  const dbPath = join(home, ".devd", "devd.db");
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put(
    CARD,
    "Todo",
    "Make add() add",
    "add() sums.\n\n## Acceptance criteria\nC1 | kind: pre-merge | assert: add sums\n",
  );
  const reviewer = new FakeReviewer((prompt) =>
    ok({
      message: prompt.startsWith("Review this devd card") ? "VERDICT: FAIL\n- [high] x" : FAIL,
      usage: null,
    }),
  );
  const withStore = <T>(fn: (s: Store) => T): T => {
    const s = Store.open(dbPath, clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return fn(s.value);
    } finally {
      s.value.close();
    }
  };
  async function cli(argv: readonly string[]) {
    const deps: CliDeps = {
      clock,
      env: { HOME: home, DEVD_TEST_KEY_ONE: "sentinel-value-one" },
      cwd: repo.dir,
      out: () => {},
      err: () => {},
      which: () => null,
      tracker: fakeFactory({ one: tracker }).factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: () => {
        throw new Error("these tests never ship");
      },
      readStdin: async () => "",
    };
    return main(argv, deps);
  }
  const remote = await repo.git([
    "for-each-ref",
    "--format=%(refname)",
    "refs/remotes/origin/main",
  ]);
  const base = await repo.git(["merge-base", remote === "" ? "main" : "origin/main", "HEAD"]);
  const tree = await repo.git(["rev-parse", "HEAD^{tree}"]);
  withStore((s) =>
    s.putVerification(
      {
        card_id: CardId.parse(CARD),
        base_commit: base,
        tree_id: tree,
        passed: true,
        verified_at: 500,
        result: VerifyResult.parse({
          card_id: CARD,
          base_commit: base,
          head_commit: base,
          tree_id: tree,
          passed: true,
          error_code: null,
          detail: null,
          class: "fix_check",
          reason: null,
          fix_check: null,
          base_outcomes: null,
          head_outcomes: null,
          attempt: 1,
          duration_ms: 10,
          verified_at: 500,
        }),
      },
      "static",
    ),
  );
  return { cli, withStore, repo };
}

describe("docs/outcome-events.md", () => {
  test("each outcome's real command appends its event with the writer the table names", async () => {
    const table = docTable();
    expect(table.map((r) => r.outcome).sort()).toEqual([
      "code-review round",
      "pmv verdict",
      "spec-review round",
      "waiver",
    ]);

    const r = await reviewRig();
    const specFile = join(r.repo.dir, "spec.md");
    await Bun.write(
      specFile,
      "# card\n\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
    );
    const events = (kind: string) => r.withStore((s) => s.eventsOfKind(kind).map((e) => e.data));
    const paths: Record<string, () => Promise<unknown>> = {
      "pmv verdict": async () => {
        r.withStore((st) =>
          st.recordPmvVerdict(
            {
              card_id: CardId.parse(CARD),
              commit_sha: "a".repeat(40),
              verdict: "FAIL",
              criteria: '[{"n":1,"verdict":"FAIL","evidence":"e"}]',
            },
            { input_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
          ),
        );
        const kind = table.find((t) => t.outcome === "pmv verdict")?.kind ?? "";
        const logged = r.withStore((st) => st.eventsOfKind(kind).map((e) => e.data));
        expect(logged).toHaveLength(1);
        return logged;
      },
      "spec-review round": () => r.cli(["review", "spec", "--card", CARD, specFile]),
      "code-review round": () =>
        r.cli(["review", "--card", CARD, "--project", "p1", "--repo", r.repo.dir, "--json"]),
      waiver: () => r.cli(["review", "waive", CARD, "F1", "--reason", "ruled on"]),
    };
    for (const row of table) {
      const run = paths[row.outcome];
      if (run === undefined) throw new Error(`no command path for ${row.outcome}`);
      const res = await run();
      if (row.outcome === "pmv verdict") {
        expect(res).toEqual([expect.objectContaining({ writer: row.writer })]);
        continue;
      }
      expect(res).toBe(row.outcome === "waiver" ? 0 : 1);
      const logged = events(row.kind);
      expect(logged.length).toBeGreaterThan(0);
      for (const data of logged) expect(data.writer).toBe(row.writer);
    }
  });
});
