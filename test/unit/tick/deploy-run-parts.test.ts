import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "../../../src/core/clock.ts";
import type { Config } from "../../../src/core/config.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { type DeployCtx, runStagingDeploys } from "../../../src/tick/deploy-run.ts";
import { newTally } from "../../../src/tick/pass.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { tempDir } from "../../helpers/tmp.ts";

const COMMIT = "1".repeat(40);
const TREE = "9".repeat(40);
const PREFIX = "runStagingDeploys.";

function world(opts: { headMs?: number; count?: number } = {}) {
  const clock = new FakeClock(1_000);
  const home = tempDir();
  const opened = Store.open(join(home, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const repo = tempDir();
  mkdirSync(join(repo, ".devd"));
  writeFileSync(
    join(repo, ".devd", "config.json"),
    JSON.stringify({
      lint: ["l"],
      test: ["t"],
      test_report: "r.xml",
      release: { mode: "auto", staging_command: ["deploy"], after_commits: 3 },
    }),
  );
  const { factory } = fakeFactory({ c: new FakeTracker([]) });
  const started: string[][] = [];
  const lines: { phase: string; ms: number }[] = [];
  const config: Config = {
    connections: {},
    projects: { p: { repo, connection: "c" } },
  };
  const ctx: DeployCtx = {
    config,
    store,
    env: { HOME: home },
    tracker: factory,
    failed: false,
    tally: newTally(),
    phase: (phase, _project, ms) => lines.push({ phase, ms }),
    seams: {
      clone: async () => {
        clock.advance(20);
        return null;
      },
      head: async () => {
        clock.advance(opts.headMs ?? 5);
        return { commit: COMMIT, tree: TREE };
      },
      commitsAfter: async () => {
        clock.advance(7);
        return opts.count ?? 3;
      },
    },
    life: {
      clock,
      runner: {
        detach: async (argv) => {
          clock.advance(30);
          started.push([...argv]);
          return ok(undefined);
        },
      },
    },
  };
  const pass = async () => {
    lines.length = 0;
    const from = clock.now();
    await runStagingDeploys(ctx, "p", []);
    const parts = lines.filter((l) => l.phase.startsWith(PREFIX));
    return {
      names: parts.map((l) => l.phase.slice(PREFIX.length)),
      ms: new Map(parts.map((l) => [l.phase.slice(PREFIX.length), l.ms])),
      sum: parts.reduce((n, l) => n + l.ms, 0),
      whole: clock.now() - from,
    };
  };
  const pass1 = () =>
    store.putVerification(
      {
        card_id: CardId.parse("C-1"),
        base_commit: "0".repeat(40),
        tree_id: TREE,
        passed: true,
        verified_at: clock.now(),
        result: {},
      },
      "full",
    );
  return { store, clock, started, pass, pass1, repo, home };
}

describe("the parts of the staging deploy rule", () => {
  test("a new due head with a stored PASS times every part and keeps its behaviour", async () => {
    const w = world();
    w.pass1();
    const r = await w.pass();
    expect(r.names).toEqual([
      "setup",
      "last-run",
      "head",
      "due",
      "tree-check",
      "disk",
      "claim",
      "start",
      "repair",
    ]);
    expect(Math.abs(r.sum - r.whole)).toBeLessThanOrEqual(1);
    expect(w.store.eventsOfKind("deploy.launch").map((e) => e.data)).toEqual([
      { project: "p", commit: COMMIT, attempt: 1, reason: "commit-count", cards: [] },
    ]);
    const dir = join(w.home, ".devd", "deploy", "p", `${COMMIT}-1`);
    expect(w.started).toEqual([
      ["deploy-exec", "p", COMMIT, "1", join(dir, "clone"), join(dir, "output.txt")],
    ]);
  });

  test("a slow head seam is the head part and nothing else", async () => {
    const w = world({ headMs: 10_000 });
    w.pass1();
    const r = await w.pass();
    expect(r.ms.get("head")).toBe(10_000);
    for (const [name, ms] of r.ms) if (name !== "head") expect(ms).toBeLessThan(1000);
  });

  test("a retry after one failed run skips head, due and tree-check", async () => {
    const w = world();
    w.pass1();
    await w.pass();
    w.store.appendDeployResultOnce({
      project: "p",
      commit: COMMIT,
      attempt: 1,
      exit: 1,
      output: "o",
    });
    const r = await w.pass();
    expect(r.names).toEqual(["setup", "last-run", "disk", "claim", "start", "repair"]);
    expect(Math.abs(r.sum - r.whole)).toBeLessThanOrEqual(1);
    expect(w.started).toHaveLength(2);
  });

  test("a young run without a result gives setup, last-run and repair", async () => {
    const w = world();
    w.pass1();
    await w.pass();
    const r = await w.pass();
    expect(r.names).toEqual(["setup", "last-run", "repair"]);
    expect(Math.abs(r.sum - r.whole)).toBeLessThanOrEqual(1);
    expect(w.started).toHaveLength(1);
  });

  test("a head that is not due writes deploy.not-due inside due and has no claim", async () => {
    const w = world({ count: 1 });
    w.pass1();
    // The write takes 500 ms of fake time, so it must be counted in the due part.
    const append = w.store.appendEvent.bind(w.store);
    spyOn(w.store, "appendEvent").mockImplementation((kind, data) => {
      if (kind === "deploy.not-due") w.clock.advance(500);
      return append(kind, data);
    });
    const r = await w.pass();
    expect(r.names).toEqual(["setup", "last-run", "head", "due", "repair"]);
    expect(r.ms.get("due")).toBeGreaterThanOrEqual(500);
    expect(Math.abs(r.sum - r.whole)).toBeLessThanOrEqual(1);
    expect(w.store.eventsOfKind("deploy.not-due")).toHaveLength(1);
    expect(w.started).toHaveLength(0);
  });
});
