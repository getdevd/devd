/**
 * The recorded line of a gate failure that the command prints on stdout: `devd ship` and
 * `devd review` report their own one-line reason, the recorder stores it, and the retry-loop
 * audit compares it. The text printed to the Engineer does not change.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { retryLoops } from "../../../src/tick/audit.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { ShipRepo, storeVerify, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";

// Each review or ship call runs about 25 git children; a test makes up to 8 calls.
setDefaultTimeout(20 * 60_000);

const SESSION = "00000000-0000-4000-8000-0000000000f1";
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

/** A FAIL reply whose blocking findings have these problems, in this order. */
function failReply(problems: readonly string[]) {
  return JSON.stringify({
    verdict: "FAIL",
    findings: problems.map((problem) => ({
      severity: "blocker",
      file: "src/a.ts",
      line: 1,
      problem,
      fix: "change it",
      criterion_ref: "C1",
      decided_ref: null,
      prior_ref: null,
      // Caused by the fix, on the changed line: no settle rule parks it in a later round.
      caused_by_fix: true,
      unrequested_edit: false,
      evidence: null,
      also: [],
    })),
  });
}

async function rig() {
  const repo = await ShipRepo.create();
  await repo.commit({ "src/a.ts": "export const a = 0;\n" }, "Add a");
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(CONFIG, repo.dir)));
  const dbPath = join(repo.home, ".devd", "devd.db");
  withStore(dbPath, (s) => {
    s.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "one",
      title: "Set a",
      description: "## Acceptance criteria\n\nC1 | kind: pre-merge | assert: a is set\n",
      saved_at: 1,
    });
    s.insertSession({
      session_id: SESSION,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "m",
      runtime: "claude",
      handle: "h",
      cwd: repo.dir,
      status: "running",
      started_at: 1,
    });
  });
  const clock = new SupervisedClock(10_000);
  const host = new FakeCodeHost(repo.remote, clock);
  let reply = failReply(["unused"]);
  const reviewer = new FakeReviewer(() => ok({ message: reply, usage: null }));
  let edits = 0;
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        ...repo.env(),
        DEVD_SESSION_SECRET: "test-secret",
        DEVD_SESSION_ID: SESSION,
        DEVD_CARD: "A-1",
        ...env,
      },
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: () => {
        throw new Error("a keyless call must not build a tracker");
      },
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git: gitRunner,
      codeHost: host.factory(),
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  return {
    /** A new commit, so the next review is a new round on a new tree. */
    async edit(verified: boolean) {
      edits++;
      await repo.commit({ "src/a.ts": `export const a = ${edits};\n` }, `Set a to ${edits}`);
      if (!verified) return;
      const key = await repo.key();
      withStore(dbPath, (s) => storeVerify(s, "A-1", key, true));
    },
    review(problems: readonly string[], json = false) {
      reply = failReply(problems);
      return cli(["review", "--card", "A-1", "--project", "p1", ...(json ? ["--json"] : [])]);
    },
    cli,
    /** Ten rebase-review rounds after a rebase: the rebase-review cap is used up. */
    async useRebaseCap() {
      const key = await repo.key();
      withStore(dbPath, (s) => {
        s.markRebased("A-1");
        for (let round = 1; round <= 10; round++)
          s.recordReviewVerdict({
            card_id: "A-1",
            base_commit: key.base,
            head_tree: key.tree,
            round,
            verdict: "FAIL",
            findings: "[]",
            rebase_review: true,
          });
      });
    },
    lines: () =>
      withStore(dbPath, (s) => s.eventsOfKind("command.failed").map((e) => String(e.data.line))),
    loops: () =>
      withStore(dbPath, (s) => {
        const row = s.getSession(SESSION);
        if (row === null) throw new Error("no session");
        return retryLoops(s, [row]);
      }),
  };
}

describe("the recorded line of a review failure", () => {
  test("a FAIL records the first blocking finding; different first findings differ", async () => {
    const r = await rig();
    await r.edit(true);
    const first = await r.review(["first problem on line 12", "other"]);
    expect(first.code).toBe(1);
    expect(first.out).toBe(
      [
        "FAIL (round 1 of 9)",
        "  F1 blocker src/a.ts:1 first problem on line 12",
        "    fix: change it",
        "  F2 blocker src/a.ts:1 other",
        "    fix: change it",
        "",
      ].join("\n"),
    );
    expect(first.err).toBe("");
    await r.edit(true);
    expect((await r.review(["second problem"])).code).toBe(1);
    expect(r.lines()).toEqual(["FAIL: first problem on line ##", "FAIL: second problem"]);
    expect(r.loops()).toEqual([]);
  });

  test("the same first finding on three rounds records three equal lines and one retry loop", async () => {
    const r = await rig();
    for (const other of ["x", "y", "z"]) {
      await r.edit(true);
      expect((await r.review(["the same problem", other])).code).toBe(1);
    }
    expect(r.lines()).toEqual(Array(3).fill("FAIL: the same problem"));
    const loops = r.loops();
    expect(loops.map((l) => [l.command, l.line])).toEqual([["review", "FAIL: the same problem"]]);
  });

  test("a refusal records its first line, the same with --json, and three make a retry loop", async () => {
    const r = await rig();
    await r.edit(false);
    const text = await r.review(["unused"]);
    expect(text.code).not.toBe(0);
    expect(text.out).toMatch(
      /^refused no-verify-pass: no PASS devd verify result for base [0-9a-f]{8} and tree [0-9a-f]{8}; run devd verify\. Valid: a PASS devd verify result for this base and tree\. Next: run devd verify in this worktree, then devd review --card A-1 again\n$/,
    );
    expect(text.err).toBe("");
    const json = await r.review(["unused"], true);
    expect(json.out).toStartWith('{"outcome":"refused"');
    expect((await r.review(["unused"])).code).toBe(text.code);
    const lines = r.lines();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toStartWith("refused no-verify-pass:");
    expect(new Set(lines).size).toBe(1);
    expect(r.loops().map((l) => l.command)).toEqual(["review"]);
  });
  test("three rebase-cap refusals record one line three times and make a retry loop", async () => {
    const r = await rig();
    await r.edit(true);
    await r.useRebaseCap();
    for (let i = 0; i < 3; i++) {
      const res = await r.review(["unused"]);
      expect(res.code).not.toBe(0);
      expect(res.out).toStartWith(
        "refused rebase-cap-reached: all 10 rebase-review rounds are used.",
      );
      expect(res.err).toBe("");
    }
    const lines = r.lines();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toStartWith(
      "refused rebase-cap-reached: all ## rebase-review rounds are used.",
    );
    expect(new Set(lines).size).toBe(1);
    expect(r.loops().map((l) => [l.command, l.line])).toEqual([["review", lines[0] ?? ""]]);
  });
});

describe("the recorded line of a ship refusal", () => {
  test("the refusal line is recorded, not the waiver line printed before it", async () => {
    const r = await rig();
    await r.edit(true);
    expect((await r.review(["a problem"])).code).toBe(1);
    const waive = await r.cli(["review", "waive", "A-1", "F1", "--reason", "ruled on"], {
      DEVD_SESSION_ID: "",
    });
    expect(waive.code).toBe(0);
    await r.edit(false);
    const ship = await r.cli(["ship", "A-1", "--project", "p1"]);
    expect(ship.code).toBe(1);
    const refusal =
      "refused no-card-text: the card text changed since you read it, or you have not read it yet; run devd card show A-1 --body, then devd ship A-1 again. Valid: the cause named in the detail removed. Next: fix the cause named in the detail, then devd ship A-1 again";
    expect(ship.out).toBe(`waived F1 (owner): ruled on\n${refusal}\n`);
    expect(ship.err).toBe("");
    const lines = r.lines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(refusal.replace(/\d/g, "#").slice(0, 200));
  });
});
