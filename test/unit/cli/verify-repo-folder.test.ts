import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { GitRunner } from "../../../src/vcs/git.ts";
import type { VerifyOutcome } from "../../../src/verify/verify.ts";
import { tempDir } from "../../helpers/tmp.ts";

// `devd verify` from a folder outside any git checkout runs in the card's HQ worktree.

const CARD = "MOX-1";
const BASE = "b".repeat(40);
// A new integration file in the Files list makes verify read the row scope.
const DESCRIPTION = "Goal.\n\n## Files\n\n- `test/integration/cli/new-thing.test.ts`\n";
// A failed unit tier makes verify read the pinned-outside report.
const UNIT_FAILED = "test-run FAILED:\n  the unit tier failed (exit 1)";

type Row = { key?: string; path: string; machine?: string };

/** A store with card MOX-1 of project p and its worktree rows; a CLI run from `outside`. */
function setup(rows: (home: string) => Row[]) {
  const home = tempDir("verify-folder-");
  mkdirSync(join(home, ".devd"));
  const outside = tempDir("verify-caller-");
  writeFileSync(join(outside, "check.json"), JSON.stringify({ no_behaviour: "a docs change" }));
  const made = rows(home);
  const keyed = made.filter((r) => r.key !== undefined);
  const primary = keyed.find((r) => r.key === "primary");
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({
      projects: {
        p:
          keyed.length === 0
            ? { repo: join(home, "repo") }
            : {
                repo: primary?.path ?? join(home, "repo"),
                repos: Object.fromEntries(keyed.map((r) => [r.key, { path: r.path }])),
              },
      },
    }),
  );
  const withStore = <T>(f: (s: Store) => T): T => {
    const s = Store.open(join(home, ".devd", "devd.db"), new FakeClock(1_000));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  };
  withStore((s) => {
    s.saveCardText({
      card_id: LinearId.parse(CARD),
      connection: "c",
      title: "t",
      description: DESCRIPTION,
      saved_at: 1,
    });
    s.insertSession({
      session_id: "s-eng",
      name: `eng:${CARD}`,
      role: "engineer",
      card_id: LinearId.parse(CARD),
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "s-eng",
      cwd: "/w",
      status: "running",
      started_at: 1,
    });
    for (const r of made)
      s.recordWorktree({
        card_id: CARD,
        machine: r.machine ?? "hq",
        path: r.path,
        branch: `devd/${CARD}`,
        created_at: 1,
        ...(r.key === undefined ? {} : { repo_key: r.key }),
      });
  });
  const gitCwds: string[] = [];
  const verifyCwds: string[] = [];
  const checks: string[] = [];
  const git: GitRunner = async ({ cwd, args }) => {
    gitCwds.push(cwd);
    const out = (exitCode: number, stdout = "") => ok({ exitCode, stdout, stderr: "" });
    if (args[0] === "rev-parse" && args[1] === "--verify") return out(0, `${BASE}\n`);
    return out(1);
  };
  async function verify() {
    let out = "";
    let err = "";
    const never = (what: string) => () => {
      throw new Error(`devd verify never reaches ${what}`);
    };
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, DEVD_SESSION_SECRET: "test-secret", DEVD_SESSION_ID: "s-eng" },
      cwd: outside,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: never("a tracker"),
      reviewer: never("a reviewer"),
      verifyResults: storedVerifyResults,
      runner: never("a session"),
      git: () => git,
      codeHost: never("a code host"),
      readStdin: async () => "",
      verifyCard: async (req): Promise<VerifyOutcome> => {
        verifyCwds.push(req.cwd);
        checks.push(req.checkPath ?? "");
        return {
          result: null,
          error: { kind: "tests-failed", detail: "exit 1", output: UNIT_FAILED },
        };
      },
    };
    const args = ["verify", "--card", CARD, "--base", "main", "--check", "check.json"];
    const code = await main(args, deps);
    return { code, out, err };
  }
  const budget = () => withStore((s) => s.verifyBudget(CardId.parse(CARD)));
  return { home, outside, verify, gitCwds, verifyCwds, checks, budget };
}

/** A worktree folder that exists. */
function folder(home: string, name: string): string {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("devd verify from a folder outside any git checkout", () => {
  test("one HQ worktree row: every repo step gets its folder; --check is the caller's", async () => {
    let w = "";
    const t = setup((home) => {
      w = folder(home, "wt");
      return [{ path: w }];
    });
    const res = await t.verify();
    expect(res.err).not.toContain("no single HQ worktree");
    expect(t.verifyCwds).toEqual([w]);
    expect(t.checks).toEqual([join(t.outside, "check.json")]);
    // The base resolve, the row scope and the pinned-outside read.
    expect(t.gitCwds.length).toBeGreaterThanOrEqual(3);
    expect(new Set(t.gitCwds)).toEqual(new Set([w]));
  });

  test("rows for keys primary and other: the primary row's folder", async () => {
    let primary = "";
    const t = setup((home) => {
      primary = folder(home, "wt-primary");
      return [
        { key: "other", path: folder(home, "wt-other") },
        { key: "primary", path: primary },
      ];
    });
    await t.verify();
    expect(t.verifyCwds).toEqual([primary]);
    expect(new Set(t.gitCwds)).toEqual(new Set([primary]));
  });

  const refused: [string, (home: string) => Row[]][] = [
    [
      "two rows, none primary",
      (home) => [
        { key: "a", path: folder(home, "wt-a") },
        { key: "b", path: folder(home, "wt-b") },
      ],
    ],
    ["a row whose folder is missing", (home) => [{ path: join(home, "gone") }]],
    ["a remote-only row", (home) => [{ path: folder(home, "wt"), machine: "m1" }]],
  ];
  for (const [name, rows] of refused) {
    test(`${name}: exit 2, one line naming the card, no verify count change`, async () => {
      const t = setup(rows);
      const before = t.budget();
      const res = await t.verify();
      expect(res.code).toBe(2);
      expect(res.err.trim().split("\n")).toHaveLength(1);
      expect(res.err).toContain(CARD);
      expect(t.verifyCwds).toEqual([]);
      expect(t.gitCwds).toEqual([]);
      expect(t.budget()).toEqual(before);
    });
  }
});
