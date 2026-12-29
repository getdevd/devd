/**
 * `devd ship` in a session on a worker: the landing facts are written to and read from
 * HQ's store, never the worker's, and a landing that HQ does not hold is never pushed.
 */

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId, LinearId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { SHIP_DEADLINE_MS } from "../../../src/ship/ship.ts";
import { type GitRunnerFactory, gitRunner } from "../../../src/vcs/git.ts";
import { budget } from "../../helpers/budget.ts";
import { inClone } from "../../helpers/clone-config.ts";
import { FakeCodeHost } from "../../helpers/fake-code-host.ts";
import { FakeReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { HQ_SSH, HqWorld, isCardRefresh, SESSION_ENV } from "../../helpers/hq-world.ts";
import { ShipRepo, storeReview, storeVerify, withStore } from "../../helpers/ship-repo.ts";
import { SupervisedClock } from "../../helpers/supervised-clock.ts";
import { lastingTempDir } from "../../helpers/tmp.ts";

// The worst test: 6 git children of the test itself and 3 ship calls, each cut by the ship deadline.
setDefaultTimeout(budget({ git: 6, calls: 3, callMs: SHIP_DEADLINE_MS }));

const STATES = [
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];

const config = {
  hq: HQ_SSH,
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

const A1 = CardId.parse("A-1");

async function setup(repoConfig: Record<string, unknown>) {
  const repo = await ShipRepo.create(
    {},
    lastingTempDir("devd-ship-hq-", () => {}),
  );
  repo.config(repoConfig);
  await repo.commit(
    { "src/greet.ts": "export const greet = 1;\n" },
    "Add the greeting\n\nThe app greets by name.",
  );
  mkdirSync(join(repo.home, ".devd"), { recursive: true });
  writeFileSync(join(repo.home, ".devd", "config.json"), JSON.stringify(inClone(config, repo.dir)));
  const tracker = new FakeTracker(STATES);
  tracker.put("A-1", "In Progress", "Greet the user", "Say hello.");
  const { factory } = fakeFactory({ one: tracker });
  const clock = new SupervisedClock(10_000);
  const world = new HqWorld(new FakeClock(10_000), undefined, A1);
  const host = new FakeCodeHost(repo.remote, clock);
  const reviewer = new FakeReviewer(() => ok({ message: "{}", usage: null }));
  const dbPath = join(repo.home, ".devd", "devd.db");
  // A worker holds no tracker key; it reads the card text its session saved.
  {
    const opened = Store.open(dbPath, clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.saveCardText({
      card_id: LinearId.parse("A-1"),
      connection: "one",
      title: "Greet the user",
      description: "Say hello.",
      saved_at: 1,
    });
    opened.value.close();
  }
  const pushes: { sha: string; hqLanding: string | null }[] = [];
  const base: GitRunnerFactory = gitRunner;
  const git: GitRunnerFactory = (d) => {
    const real = base(d);
    return async (req) => {
      if (req.args[0] === "push") {
        const hqLanding = world.store((s) => s.landingCommit(A1));
        pushes.push({ sha: req.args.join(" "), hqLanding });
      }
      return real(req);
    };
  };
  async function ship() {
    let out = "";
    let errText = "";
    const deps: CliDeps = {
      clock,
      env: {
        ...repo.env(),
        ...SESSION_ENV,
        DEVD_CARD: "A-1",
        DEVD_TEST_KEY_ONE: "sentinel-value-one",
      },
      cwd: repo.dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        errText += t;
      },
      which: () => null,
      tracker: factory,
      reviewer: reviewer.factory(),
      verifyResults: storedVerifyResults,
      runner: () => {
        throw new Error("these tests never start a session");
      },
      git,
      codeHost: host.factory(),
      readStdin: async () => "",
      transport: world,
    };
    const code = await main(["ship", "A-1", "--project", "p1"], deps);
    return { code, out: out.trim(), err: errText };
  }
  async function pass() {
    const key = await repo.key();
    withStore(dbPath, (s) => {
      storeVerify(s, "A-1", key, true);
    });
    // The review verdict is HQ's, not the worker's.
    world.store((s) => storeReview(s, "A-1", key, "PASS"));
  }
  const worker = <T>(body: (s: Store) => T) => withStore(dbPath, body);
  const hqOps = () =>
    world.calls
      .filter((c) => !isCardRefresh(c.argv))
      .map((c) => c.argv[c.argv.indexOf("hq-store") + 1])
      .filter((o) => o !== undefined);
  return { repo, world, host, pass, ship, pushes, worker, hqOps };
}

describe("devd ship on a worker", () => {
  test("a direct landing is recorded on HQ and not on the worker", async () => {
    const t = await setup({ ship_mode: "direct" });
    await t.pass();
    const res = await t.ship();
    expect({ code: res.code, out: res.out }).toEqual({ code: 0, out: "merged" });
    const landed = await t.repo.remoteRef("refs/heads/main");
    expect(t.world.store((s) => s.landingCommit(A1))).toBe(landed);
    expect(typeof t.world.store((s) => s.getCard(A1))?.merge_time).toBe("number");
    expect(t.worker((s) => s.landingCommit(A1))).toBeNull();
    expect(t.worker((s) => s.getCard(A1))).toBeNull();
    // Write before push: HQ held the pushed commit when the push call ran.
    expect(t.pushes).toHaveLength(1);
    expect(t.pushes[0]?.hqLanding).toBe(landed);
  });

  test("a PR merged on the host is recorded on HQ with its merge commit", async () => {
    const t = await setup({ ship_mode: "pr", ship_checks: [] });
    await t.pass();
    expect((await t.ship()).out).toBe("merged");
    const landed = await t.repo.remoteRef("refs/heads/main");
    // The merge, the landing commit and the card.landed are one call on HQ.
    expect(t.hqOps()).toContain("finishLanding");
    expect(t.world.store((s) => s.landingCommit(A1))).toBe(landed);
    const merged = t.world.store((s) => s.getCard(A1));
    expect(merged?.merge_time).toBe(t.host.prs[0]?.mergedAt ?? -1);
    expect(typeof merged?.merge_time).toBe("number");
    expect(t.worker((s) => s.landingCommit(A1))).toBeNull();
    expect(t.worker((s) => s.getCard(A1))).toBeNull();
  });

  test("recordLanding failing refuses before any push", async () => {
    const t = await setup({ ship_mode: "direct" });
    await t.pass();
    t.world.failIf = (c) =>
      c.argv.includes("recordLanding") ? { kind: "unreachable", detail: "no route" } : null;
    const res = await t.ship();
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("HQ down, retry");
    expect(t.pushes).toHaveLength(0);
    expect(await t.repo.remoteRef("refs/heads/main")).toBe(
      await t.repo.gitIn(t.repo.other, ["rev-parse", "HEAD"]),
    );
    expect(t.world.store((s) => s.landingCommit(A1))).toBeNull();
  });

  for (const failing of ["getCard", "landingCommit"]) {
    test(`HQ down at ${failing} exits non-zero and writes and pushes nothing`, async () => {
      const t = await setup({ ship_mode: "direct" });
      await t.pass();
      t.world.failIf = (c) =>
        c.argv.includes(failing) ? { kind: "unreachable", detail: "no route" } : null;
      const res = await t.ship();
      expect(res.code).not.toBe(0);
      expect(res.out).toContain("HQ down, retry");
      expect(t.pushes).toHaveLength(0);
      // The ship.call log entry is the one write: it records the refused call itself.
      expect(
        t
          .hqOps()
          .filter(
            (o) =>
              o !== "getCard" &&
              o !== "landingCommit" &&
              o !== "appendEvent" &&
              o !== "findingWaiversForCard",
          ),
      ).toEqual([]);
      expect(t.world.store((s) => s.landingCommit(A1))).toBeNull();
      expect(t.world.store((s) => s.getCard(A1))).toBeNull();
    });
  }
});
