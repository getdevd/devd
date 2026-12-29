/**
 * A command in a session on a worker reviews with HQ's review tool and model, never with
 * the worker's own config. A failed read stops the command before any review work.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import type { HqOps } from "../../../src/cli/hq-ops.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { CardId } from "../../../src/core/ids.ts";
import { ok } from "../../../src/core/result.ts";
import { type NewSession, type SessionUsage, Store } from "../../../src/core/store.ts";
import { FakeReviewer, FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import {
  depsFor,
  HQ_SSH,
  HqWorld,
  homeWith,
  isCardRefresh,
  run,
  SESSION_ENV,
  TEST_HQ_OPS,
} from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const STATES = { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" };
const CONNECTIONS = {
  one: { kind: "linear", workspace: "w", team: "MOX", api_key_env: "K", states: STATES },
};
const PROJECTS = { devd: { repo: "/nonexistent", connection: "one" } };
const LOCAL = { review_tool: "codex", review_model: "m-local" };
const USAGE: SessionUsage = {
  input_tokens: 1,
  cache_read_tokens: 0,
  cache_creation_tokens: 0,
  output_tokens: 1,
};

/** The worker's own row for the session of `SESSION_ENV`. */
function session(card: string, project: string): NewSession {
  return {
    session_id: SESSION_ENV.DEVD_SESSION_ID,
    name: `eng:${card}`,
    role: "engineer",
    card_id: card,
    project,
    machine: "w1",
    runtime: "claude",
    handle: SESSION_ENV.DEVD_SESSION_ID,
    cwd: "/w",
    status: "running",
    started_at: 1,
  };
}

/** The shipped ops of an HQ from before `reviewSettings`. */
const OLD_OPS: HqOps = Object.fromEntries(
  Object.entries(TEST_HQ_OPS).filter(([name]) => name !== "reviewSettings"),
);

/** Adds `extra` to the config of HQ's home. */
function setHqConfig(hq: HqWorld, extra: object) {
  const path = join(hq.home, ".devd", "config.json");
  const base: unknown = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...(base instanceof Object ? base : {}), ...extra }));
}

const settingsCalls = (hq: HqWorld) =>
  hq.calls.filter((c) => c.argv.includes("hq-store") && c.argv.includes("reviewSettings"));

/** HQ with claude and model `m-hq`; a worker whose own config says codex and `m-local`. */
function world(opts: { ops?: HqOps; workerConfig?: object; env?: Record<string, string> } = {}) {
  const clock = new FakeClock(1_000);
  const hq = new HqWorld(clock, opts.ops ?? TEST_HQ_OPS);
  setHqConfig(hq, { review_tool: "claude", review_model: "m-hq" });
  const workerHome = homeWith(
    opts.workerConfig ?? { hq: HQ_SSH, connections: CONNECTIONS, projects: PROJECTS, ...LOCAL },
  );
  const tracker = new FakeTracker([{ id: "s", name: "In Progress" }]);
  tracker.put(
    "MOX-1",
    "In Progress",
    "t",
    "## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: pre-merge | assert: x\n",
  );
  const reviewer = new FakeReviewer(() => {
    throw new Error("the review is not reached");
  });
  const specReviewer = new FakeSpecReviewer(() =>
    ok({ message: "VERDICT: PASS\nfine", usage: USAGE }),
  );
  const judge = new FakeReviewer(() => {
    throw new Error("the judge is not called here");
  });
  const cwd = tempDir();
  const deps = (factory = reviewer.factory()): CliDeps => ({
    ...depsFor(
      {
        home: workerHome,
        clock,
        env: { ...(opts.env ?? SESSION_ENV), K: "key" },
        transport: hq,
      },
      () => {},
      (t) => {
        err += t;
      },
    ),
    cwd,
    tracker: fakeFactory({ one: tracker }).factory,
    reviewer: factory,
  });
  let err = "";
  const ownSession = Store.open(join(workerHome, ".devd", "devd.db"), clock);
  if (!ownSession.ok) throw new Error(ownSession.error.kind);
  ownSession.value.insertSession(session("MOX-1", "devd"));
  ownSession.value.close();
  const draft = join(cwd, "draft.md");
  writeFileSync(
    draft,
    "# card\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n",
  );
  const local = <T>(body: (s: Store) => T): T => {
    const s = Store.open(join(workerHome, ".devd", "devd.db"), clock);
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return body(s.value);
    } finally {
      s.value.close();
    }
  };
  return {
    hq,
    deps,
    reviewer,
    specReviewer,
    local,
    review: async () => ({ code: await main(["review", "--card", "MOX-1"], deps()), err }),
    judge,
    ship: async () => ({
      code: await main(["ship", "MOX-1"], {
        ...deps(),
        judge: judge.factory(),
        // Ship stops at its first git call, so no real git or timer runs.
        git: () => async () => ok({ exitCode: 128, stdout: "", stderr: "not a git repository" }),
      }),
      err,
    }),
    spec: async (extra: readonly string[] = []) => ({
      code: await main(
        ["review", "spec", "--card", "MOX-1", draft, ...extra],
        deps(specReviewer.factory()),
      ),
      err,
    }),
  };
}

describe("devd hq-store reviewSettings", () => {
  const ask = async (config: object) => {
    const res = await run(["hq-store", "reviewSettings", "{}"], {
      home: homeWith(config),
      clock: new FakeClock(1),
    });
    expect(res.code).toBe(0);
    return JSON.parse(res.out);
  };

  test("answers HQ's own tool and model", async () => {
    expect(await ask({ review_tool: "claude", review_model: "m-hq" })).toEqual({
      ok: true,
      value: { tool: "claude", model: "m-hq", rest: [{ tool: "codex", model: null }] },
    });
    expect(await ask({})).toEqual({
      ok: true,
      value: { tool: "claude", model: null, rest: [{ tool: "codex", model: null }] },
    });
    expect((await ask({ review_tool: "codex" })).value.tool).toBe("codex");
  });
});

test("an unbound worker lead cannot capture the first spec policy for another lane's card", async () => {
  const w = world({ env: { ...SESSION_ENV, DEVD_ROLE: "tl", DEVD_CARD: "" } });
  const policy = { engineer: "local", verifier: "local", reviewers: { default: ["local"] } };
  setHqConfig(w.hq, {
    review_model: "local",
    model_registry: [{ alias: "local", provider: "anthropic", model: "claude-sonnet-5-5" }],
    connections: { ...CONNECTIONS, two: CONNECTIONS.one },
    projects: {
      devd: { ...PROJECTS.devd, lead_policy: policy },
      other: { repo: "/other", connection: "two", lead_policy: policy },
    },
  });
  w.hq.store((store) => {
    store.deleteSession(SESSION_ENV.DEVD_SESSION_ID);
    store.insertSession({
      ...session("MOX-1", "devd"),
      name: "tl:devd",
      role: "tl",
      card_id: null,
    });
  });
  const result = await w.spec(["--project", "devd"]);
  expect(result.code).toBe(1);
  expect(result.err).toContain("run this review on the configured spec evidence host");
  expect(w.specReviewer.toolsGiven).toEqual([]);
  expect(w.hq.store((store) => store.leadPolicySnapshot("devd", "MOX-1"))).toBeNull();
  expect(w.hq.store((store) => store.leadPolicySnapshot("other", "MOX-1"))).toBeNull();
});

describe("a worker reviews with HQ's settings", () => {
  test("devd review builds the reviewer with HQ's tool and model", async () => {
    const w = world();
    await w.review();
    expect(w.reviewer.toolsGiven).toEqual(["claude", "codex"]);
    expect(w.reviewer.modelsGiven).toEqual(["m-hq", "latest"]);
    expect(settingsCalls(w.hq)).toHaveLength(1);
  });

  test("devd review spec builds the reviewer with HQ's tool and model", async () => {
    const w = world();
    await w.spec();
    expect(w.specReviewer.toolsGiven).toEqual(["claude", "codex"]);
    expect(w.specReviewer.modelsGiven).toEqual(["m-hq", "latest"]);
    expect(settingsCalls(w.hq)).toHaveLength(1);
  });

  test("a worker discovers HQ-only spec evidence without starting a local reviewer", async () => {
    const w = world();
    setHqConfig(w.hq, {
      projects: {
        devd: {
          ...PROJECTS.devd,
          spec: {
            evidence: {
              staging: {
                origin: "https://evidence.example.org",
                credential_file: "/srv/private/reviewer.json",
                access_identity: "staging-reader",
              },
            },
          },
        },
      },
    });
    const result = await w.spec();
    expect(result.code).toBe(1);
    expect(result.err).toContain("run this review on the configured spec evidence host");
    expect(result.err).not.toContain("/srv/private");
    expect(w.specReviewer.toolsGiven).toEqual([]);
    expect(settingsCalls(w.hq)).toHaveLength(1);
  });

  test("HQ uses the authenticated card binding over the caller's supplied legacy project", async () => {
    const w = world({
      workerConfig: {
        hq: HQ_SSH,
        connections: CONNECTIONS,
        projects: { ...PROJECTS, legacy: PROJECTS.devd },
      },
    });
    setHqConfig(w.hq, {
      projects: {
        legacy: PROJECTS.devd,
        devd: {
          ...PROJECTS.devd,
          spec: {
            evidence: {
              staging: {
                origin: "https://evidence.example.org",
                credential_file: "/srv/private/reviewer.json",
                access_identity: "staging-reader",
              },
            },
          },
        },
      },
    });
    const spoof = await w.spec(["--project", "legacy"]);
    expect(spoof.code).toBe(1);
    expect(spoof.err).toContain("run this review on the configured spec evidence host");
    expect(w.specReviewer.toolsGiven).toEqual([]);
  });

  test("a worker command outside a session cannot fall through to a local legacy review", async () => {
    const w = world({ env: {} });
    const res = await w.spec(["--project", "devd"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("run this review on the configured spec evidence host");
    expect(w.specReviewer.toolsGiven).toEqual([]);
    expect(settingsCalls(w.hq)).toHaveLength(0);
  });

  const failures: [string, (w: ReturnType<typeof world>) => void, () => HqOps][] = [
    [
      "HQ is down",
      (w) => {
        w.hq.failIf = (c) =>
          c.argv.includes("reviewSettings") ? { kind: "unreachable", detail: "no route" } : null;
      },
      () => TEST_HQ_OPS,
    ],
    ["HQ is older and has no reviewSettings op", () => {}, () => OLD_OPS],
  ];
  for (const [name, arrange, ops] of failures) {
    test(`devd review stops before any review work when ${name}`, async () => {
      const w = world({ ops: ops() });
      arrange(w);
      const budget = w.hq.store((s) => s.reviewBudget("MOX-1"));
      const res = await w.review();
      expect(res.code).toBe(1);
      expect(res.err).toContain("cannot read review settings: ");
      expect(w.reviewer.toolsGiven).toEqual([]);
      expect(w.hq.store((s) => s.reviewBudget("MOX-1"))).toEqual(budget);
      expect(w.hq.store((s) => s.eventsOfKind("review.call"))).toEqual([]);
      expect(w.local((s) => s.eventsOfKind("review.call"))).toEqual([]);
    });

    test(`devd review spec stops before any review work when ${name}`, async () => {
      const w = world({ ops: ops() });
      arrange(w);
      const res = await w.spec();
      expect(res.code).toBe(1);
      expect(res.err).toContain("cannot read review settings: ");
      expect(w.specReviewer.toolsGiven).toEqual([]);
      expect(w.local((s) => s.specReviewsForCard("MOX-1"))).toEqual([]);
    });
  }
});

/**
 * What `reviewSettingsOf` answers for `config`, loaded inside the test so a base without it
 * fails each test by assertion instead of failing to load the file.
 */
async function settingsOf(
  deps: CliDeps,
  config: { review_tool?: "claude" | "codex"; review_model?: string },
) {
  const mod = await import("../../../src/cli/ledger-of.ts");
  expect(mod.reviewSettingsOf).toBeDefined();
  return mod.reviewSettingsOf(deps, config);
}

describe("outside a worker session the local config is read", () => {
  test("no session: local values, and no HQ call", async () => {
    const w = world({ env: {} });
    await w.review();
    expect(w.reviewer.toolsGiven).toEqual(["codex", "claude"]);
    expect(w.reviewer.modelsGiven).toEqual(["m-local", "latest"]);
    expect(await settingsOf(w.deps(), { review_tool: "codex", review_model: "m-local" })).toEqual(
      ok({ tool: "codex", model: "m-local", rest: [{ tool: "claude", model: null }] }),
    );
    expect(w.hq.calls).toEqual([]);
  });

  test("a session on HQ (no hq key): local values, and no HQ call", async () => {
    const w = world({ workerConfig: { connections: CONNECTIONS, projects: PROJECTS, ...LOCAL } });
    await w.spec();
    expect(w.specReviewer.toolsGiven).toEqual(["codex", "claude"]);
    expect(w.specReviewer.modelsGiven).toEqual(["m-local", "latest"]);
    expect(await settingsOf(w.deps(), {})).toEqual(
      ok({ tool: "claude", model: null, rest: [{ tool: "codex", model: null }] }),
    );
    expect(w.hq.calls).toEqual([]);
  });
});

describe("a review model that does not fit the review tool", () => {
  const onHq = (review: object) =>
    world({ env: {}, workerConfig: { connections: CONNECTIONS, projects: PROJECTS, ...review } });

  test("claude with a codex model stops before any reviewer is built", async () => {
    const w = onHq({ review_tool: "claude", review_model: "gpt-6.1-terra" });
    const res = await w.review();
    expect(res.code).toBe(1);
    expect(res.err).toContain(
      "cannot read review settings: review model gpt-6.1-terra does not fit review tool claude",
    );
    expect(w.reviewer.toolsGiven).toEqual([]);
  });

  test("codex with a claude model stops before any reviewer is built", async () => {
    const w = onHq({ review_tool: "codex", review_model: "claude-opus-5-5" });
    const res = await w.spec(["--project", "devd"]);
    expect(res.code).toBe(1);
    expect(res.err).toContain("review model claude-opus-5-5 does not fit review tool codex");
    expect(w.specReviewer.toolsGiven).toEqual([]);
  });

  test("HQ's own misfit reaches the worker as the same error", async () => {
    const w = world();
    setHqConfig(w.hq, { review_tool: "claude", review_model: "gpt-6.1-terra" });
    const res = await w.review();
    expect(res.code).toBe(1);
    expect(res.err).toContain("review model gpt-6.1-terra does not fit review tool claude");
    expect(w.reviewer.toolsGiven).toEqual([]);
  });

  for (const model of ["claude-opus-5-5", "latest"])
    test(`claude with ${model} builds the reviewer`, async () => {
      const w = onHq({ review_tool: "claude", review_model: model });
      await w.review();
      expect(w.reviewer.toolsGiven).toEqual(["claude", "codex"]);
      expect(w.reviewer.modelsGiven).toEqual([model, "latest"]);
      expect(await settingsOf(w.deps(), { review_tool: "claude", review_model: model })).toEqual(
        ok({ tool: "claude", model, rest: [{ tool: "codex", model: null }] }),
      );
    });
});

describe("devd ship on a worker reads the judge's settings from HQ", () => {
  test("HQ's settings are read once, and the worker's own are not used", async () => {
    const w = world();
    const res = await w.ship();
    expect(res.err).not.toContain("cannot read review settings");
    expect(settingsCalls(w.hq)).toHaveLength(1);
    // The judge is built only when the card lands, which this refused step does not reach.
    expect(w.judge.toolsGiven).toEqual([]);
  });

  const stops: [string, (w: ReturnType<typeof world>) => void, HqOps][] = [
    [
      "HQ is down",
      (w) => {
        w.hq.failIf = (c) =>
          c.argv.includes("reviewSettings") ? { kind: "unreachable", detail: "no route" } : null;
      },
      TEST_HQ_OPS,
    ],
    ["HQ is older and has no reviewSettings op", () => {}, OLD_OPS],
  ];
  for (const [name, arrange, ops] of stops)
    test(`it stops before any ship step when ${name}`, async () => {
      const w = world({ ops });
      arrange(w);
      const hqBefore = w.hq.store((s) => ({
        events: s.eventsOfKind("card.landed", "card.moved", "card.move-pending", "review.call"),
        landing: s.landingCommit(CardId.parse("MOX-1")),
        card: s.getCard(CardId.parse("MOX-1")),
      }));
      const localBefore = w.local((s) => s.eventsOfKind("card.moved", "card.move-pending"));
      const res = await w.ship();
      expect(res.code).toBe(1);
      expect(res.err).toContain("cannot read review settings: ");
      expect(w.judge.toolsGiven).toEqual([]);
      expect(
        w.hq.store((s) => ({
          events: s.eventsOfKind("card.landed", "card.moved", "card.move-pending", "review.call"),
          landing: s.landingCommit(CardId.parse("MOX-1")),
          card: s.getCard(CardId.parse("MOX-1")),
        })),
      ).toEqual(hqBefore);
      expect(w.local((s) => s.eventsOfKind("card.moved", "card.move-pending"))).toEqual(
        localBefore,
      );
      // Besides the settings call, HQ got only the records of the command: its start and its failure.
      const others = w.hq.calls.filter(
        (c) => !c.argv.includes("reviewSettings") && !isCardRefresh(c.argv),
      );
      expect(
        others.every((c) =>
          c.argv.some((w) => w.includes('"command.failed"') || w.includes('"command.started"')),
        ),
      ).toBe(true);
    });
});
