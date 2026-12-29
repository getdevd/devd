import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { err } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import type { Transport } from "../../../src/remote/transport.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { ran } from "../../helpers/fake-transport.ts";
import {
  depsFor,
  HQ_SSH,
  HqWorld,
  homeWith,
  remoteCall,
  TEST_HQ_OPS,
} from "../../helpers/hq-world.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";

type Helper = typeof import("../../helpers/card-worktree.ts");
const loadHelper = async (): Promise<Helper> => {
  const mod = await import("../../helpers/card-worktree.ts").catch(() => null);
  expect(mod?.cardBranch).toBeDefined();
  if (mod === null) throw new Error("no helper");
  return mod;
};

const CARD = "MOX-1";
/** The key of the card in the stores. */
const KEY = "w_MOX-1";
const TEXT = "## Decided\n\nD1 | scope: src/a.ts | topic: t | reason: r\n";
const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };

/**
 * HQ at the cap for the card; its last review listed src/a.ts and src/spawn.ts. The card
 * worktree exists only on the worker, with its own home, config and store. The worker
 * reaches HQ through its own `hq` config, and HQ's manager reaches the worker through
 * the machine transport.
 */
async function world(workerPaths: string[] | null, alternateClone = false) {
  const { cardBranch } = await loadHelper();
  const clock = new FakeClock(1_800_000_000_000);
  const hq = new HqWorld(clock, TEST_HQ_OPS, KEY);
  hq.store((s) => {
    s.addSpecReview({
      card_id: KEY,
      round: 1,
      verdict: "PASS",
      reply: "",
      draft_sha256: createHash("sha256").update(TEXT).digest("hex"),
      draft: TEXT,
    });
    seedSpecState(s, KEY, "PASS", TEXT);
    for (let r = 1; r <= 3; r++)
      s.recordReviewVerdict({
        card_id: KEY,
        base_commit: "b",
        head_tree: `t${r}`,
        round: r,
        verdict: "FAIL",
        findings: "[]",
      });
    s.appendEvent("review.call", {
      card: KEY,
      outcome: "FAIL",
      paths: ["src/a.ts", "src/spawn.ts"],
    });
  });
  const branch = workerPaths === null ? null : cardBranch(KEY, workerPaths);
  const tracker = new FakeTracker([{ id: "s", name: "In Progress" }]);
  tracker.put(CARD, "In Progress", "t", TEXT);
  let out = "";
  let err = "";
  const workerHome = homeWith({
    hq: HQ_SSH,
    connections: {
      one: { kind: "linear", workspace: "w", team: "MOX", api_key_env: "K", states: STATES },
    },
    projects: {
      devd: {
        repo: alternateClone ? "/nonexistent" : (branch?.cwd ?? "/nonexistent"),
        connection: "one",
      },
    },
  });
  // A worker holds no tracker key; it checks the card text its sessions saved.
  {
    const opened = Store.open(join(workerHome, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.saveCardText({
      card_id: KEY,
      connection: "one",
      title: "t",
      description: TEXT,
      saved_at: 1,
    });
    opened.value.close();
  }
  // The Engineer session runs in the card worktree of a clone that is not the project repo.
  const sessionCwd =
    branch === null ? "/no/such/worktree" : join(branch.cwd, ".devd", "worktrees", KEY);
  {
    const db = new Database(join(hq.home, ".devd", "devd.db"));
    db.query("UPDATE sessions SET cwd = ?").run(sessionCwd);
    db.close();
  }
  const calls: string[][] = [];
  const stdins: (string | undefined)[] = [];
  const toWorker: Transport = {
    exec: async (machine, argv, opts) => {
      calls.push([machine, ...argv]);
      stdins.push(opts.stdin);
      const sent = remoteCall(argv, opts.stdin);
      let wout = "";
      let werr = "";
      const worker: CliDeps = {
        ...depsFor(
          {
            home: workerHome,
            clock,
            env: { K: "key", ...sent.env, DEVD_SESSION_SECRET: sent.secret },
            transport: hq,
          },
          (t) => {
            wout += t;
          },
          (t) => {
            werr += t;
          },
        ),
        tracker: fakeFactory({ one: tracker }).factory,
        ...(branch === null ? {} : { readChange: branch.readChange }),
      };
      const code = await main(argv.slice(argv.indexOf("devd") + 1), worker);
      return ran(code, wout, werr);
    },
  };
  const manager: CliDeps = {
    ...depsFor(
      { home: hq.home, clock, env: {}, transport: toWorker },
      (t) => {
        out += t;
      },
      (t) => {
        err += t;
      },
    ),
  };
  const capExtra = () => hq.store((s) => s.reviewBudget(KEY).cap_extra);
  return { manager, hq, calls, stdins, capExtra, out: () => out, err: () => err };
}

test("raise-cap from the HQ manager reads the diff on the worker and updates the cap on HQ", async () => {
  // The history lists spawn.ts; the worker branch no longer changes it.
  const w = await world(["src/a.ts"]);
  const events = JSON.stringify(w.hq.store((s) => s.eventsOfKind("review.call")));
  expect(w.capExtra()).toBe(0);
  expect(await main(["review", "raise-cap", CARD], w.manager)).toBe(0);
  expect(w.calls.map((c) => c[0])).toEqual(["w1"]);
  // The remote shell finds devd on its PATH and reads the secret from stdin; the call holds an
  // HQ key and no session id, and the secret is on stdin only.
  expect(w.calls[0]?.slice(1, 4)).toEqual(["sh", "-c", expect.stringContaining("PATH=")]);
  const sent = w.calls[0] ?? [];
  expect(sent.some((word) => word.startsWith("DEVD_HQ_KEY=k"))).toBe(true);
  expect(sent.some((word) => word.includes("DEVD_SESSION_ID"))).toBe(false);
  const secret = (w.stdins[0] ?? "").trim();
  expect(secret).not.toBe("");
  expect(sent.join(" ")).not.toContain(secret);
  expect(w.calls[0]?.slice(-8)).toEqual([
    "devd",
    "review",
    "raise-cap",
    KEY,
    "--project",
    "devd",
    "--cwd",
    expect.stringContaining(`.devd/worktrees/${KEY}`),
  ]);
  expect(w.capExtra()).toBeGreaterThan(0);
  expect(w.hq.calls.some((c) => c.argv.includes("hq-store"))).toBe(true);
  expect(JSON.stringify(w.hq.store((s) => s.eventsOfKind("review.call")))).toBe(events);
});

test("raise-cap refuses scope-mismatch for a file in the worker branch that no scope names", async () => {
  const w = await world(["src/a.ts", "src/spawn.ts"]);
  expect(await main(["review", "raise-cap", CARD], w.manager)).toBe(3);
  expect(w.err()).toContain("refused scope-mismatch");
  expect(w.err()).toContain("src/spawn.ts");
  expect(w.capExtra()).toBe(0);
  const err = w.err();
  expect(err.startsWith("refused scope-mismatch:")).toBe(true);
  const at = [
    "1. edit the card text to add a Decided scope line that covers src/spawn.ts",
    "2. pass `devd review spec`",
    "3. run `devd review raise-cap` again",
  ].map((t) => err.indexOf(t));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect(at).toEqual([...at].sort((a, b) => a - b));
});

test("raise-cap refuses when no machine can read the diff, and does not use the history", async () => {
  const w = await world(null);
  expect(await main(["review", "raise-cap", CARD], w.manager)).not.toBe(0);
  expect(w.err()).toContain("refused scope-unreadable");
  expect(w.err()).toContain("the review cap was not changed");
  expect(w.capExtra()).toBe(0);
});

test("a lost worker reply says the cap may have changed and to check HQ before a retry", async () => {
  const w = await world(["src/a.ts"]);
  const lost: Transport = {
    exec: async () => err({ kind: "timeout", timeoutMs: 1 }),
  };
  expect(await main(["review", "raise-cap", CARD], { ...w.manager, transport: lost })).not.toBe(0);
  expect(w.err()).toContain("may have changed");
  expect(w.err()).toContain("check the cap on HQ before you run raise-cap again");
});

test("raise-cap sends the session cwd and reads the paths from that clone", async () => {
  const w = await world(["src/a.ts"], true);
  expect(await main(["review", "raise-cap", CARD], w.manager)).toBe(0);
  const argv = w.calls[0] ?? [];
  expect(argv.at(-2)).toBe("--cwd");
  expect(argv.at(-1)).toContain(`.devd/worktrees/${KEY}`);
  expect(w.err()).not.toContain("scope-unreadable");
  expect(w.capExtra()).toBeGreaterThan(0);
});

test("raise-cap refuses scope-unreadable when the session cwd has no readable branch", async () => {
  const w = await world(null, true);
  expect(await main(["review", "raise-cap", CARD], w.manager)).not.toBe(0);
  expect(w.err()).toContain("refused scope-unreadable");
  expect(w.capExtra()).toBe(0);
});

test("raise-cap does not fall back to the project clone when the session cwd is unreadable", async () => {
  const w = await world(["src/a.ts"]);
  const db = new Database(join(w.hq.home, ".devd", "devd.db"));
  db.query("UPDATE sessions SET cwd = ?").run("/no/such/worktree");
  db.close();
  expect(await main(["review", "raise-cap", CARD], w.manager)).not.toBe(0);
  expect(w.err()).toContain("refused scope-unreadable");
  expect(w.capExtra()).toBe(0);
});
