import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { checkoutDir, tempDir } from "../../helpers/tmp.ts";

/** Spec review refuses a draft with no numbered criteria, as spawn does. */
const CRITERIA =
  "\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: x\n";

const USAGE = { input_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 1 };

/** The reply with each \`draft\` quote replaced by the first line of the draft in the prompt. */
const quoteDraft = (prompt: string, message: string): string =>
  message.replaceAll("`draft`", `\`${/\n```\n([^\n]*)\n/.exec(prompt)?.[1] ?? ""}\``);

function setup(config: object = { spec: { rounds: 2 } }) {
  const home = tempDir();
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ connections: {}, projects: {}, ...config }),
  );
  const dbPath = join(home, ".devd", "devd.db");
  const dir = checkoutDir();
  const replies: string[] = [];
  const reviewer = new FakeSpecReviewer((prompt) =>
    ok({ message: quoteDraft(prompt, replies.shift() ?? "VERDICT: PASS"), usage: USAGE }),
  );
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put("A-1", "Todo", undefined, undefined, {
    projectId: "tracker-p",
    projectName: "Tracker P",
  });
  tracker.put("A-2", "Todo", undefined, undefined, { projectId: "tracker-q" });
  const { factory } = fakeFactory({ one: tracker, two: tracker });
  let writeFile: CliDeps["writeFile"];
  async function cli(argv: readonly string[], env: Record<string, string> = {}) {
    let out = "";
    let err = "";
    const deps: CliDeps = {
      clock: new FakeClock(1_000),
      env: { HOME: home, TEST_KEY: "fake-key", ...env },
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      which: () => null,
      tracker: factory,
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
      writeFile,
    };
    const code = await main(argv, deps);
    return { code, out, err };
  }
  let n = 0;
  const spec = (card: string, ...more: string[]) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, `draft ${n}\n${CRITERIA}`);
    return cli(["review", "spec", path, "--card", card, ...more]);
  };
  const draft = (text: string) => {
    const path = join(dir, `d${++n}`);
    writeFileSync(path, text + CRITERIA);
    return path;
  };
  const specAt = (card: string, path: string, ...more: string[]) =>
    cli(["review", "spec", path, "--card", card, ...more]);
  function withStore<T>(f: (s: Store) => T): T {
    const s = Store.open(dbPath, new FakeClock(1));
    if (!s.ok) throw new Error(s.error.kind);
    try {
      return f(s.value);
    } finally {
      s.value.close();
    }
  }
  const asks = () =>
    withStore((s) => [1, 2, 3, 4, 5].map((i) => s.getMessage(i)).filter((m) => m !== null));
  const events = () => withStore((s) => s.eventsOfKind("spec.cap-asked"));
  const rows = (card: string) => withStore((s) => s.specReviewsForCard(card));
  return {
    reviewer,
    tracker,
    replies,
    cli,
    spec,
    draft,
    specAt,
    withStore,
    asks,
    events,
    rows,
    setWriter: (w: CliDeps["writeFile"]) => {
      writeFile = w;
    },
  };
}

test("default and scoped spec round caps through the CLI router", async () => {
  const cases: [object, string | undefined, number][] = [
    [{}, undefined, 3],
    [
      {
        spec: { rounds: 4 },
        projects: { p: { repo: tempDir(), spec: { rounds: 5 } }, q: { repo: tempDir() } },
      },
      "p",
      5,
    ],
    [
      {
        spec: { rounds: 4 },
        projects: { p: { repo: tempDir(), spec: { rounds: 5 } }, q: { repo: tempDir() } },
      },
      "q",
      4,
    ],
  ];
  for (const [config, project, cap] of cases) {
    const t = setup(config);
    for (let i = 0; i < cap; i++) {
      t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
      const result = await t.spec("A-1", ...(project ? ["--project", project] : []));
      expect(result.err).not.toContain("refused spec-cap");
    }
    expect(t.reviewer.prompts).toHaveLength(cap);
    const refused = await t.spec("A-1", ...(project ? ["--project", project] : []));
    expect(refused.err).toContain(`had ${cap} spec reviews`);
    expect(refused.err).toContain("spec.rounds");
    expect(t.reviewer.prompts).toHaveLength(cap);
  }
});

test("normal spec review resolves the card tracker project", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const t = setup({
    connections: {
      one: { kind: "linear", workspace: "fake", team: "A", api_key_env: "TEST_KEY", states },
    },
    spec: { rounds: 4 },
    projects: {
      p: { repo: tempDir(), connection: "one", tracker_project: "Tracker P", spec: { rounds: 5 } },
      q: { repo: tempDir(), connection: "one", tracker_project: "tracker-q" },
    },
  });
  const cards: [string, number][] = [
    ["A-1", 5],
    ["A-2", 4],
  ];
  for (const [card, cap] of cards) {
    for (let i = 0; i < cap; i++) {
      t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
      expect((await t.spec(card)).err).not.toContain("refused spec-cap");
    }
    const refused = await t.spec(card);
    expect(refused.err).toContain(`had ${cap} spec reviews`);
    expect(refused.err).toContain("spec.rounds");
  }
  const wrong = await t.spec("A-1", "--project", "q");
  expect(wrong.err).toContain("belongs to project p, not q");
  expect(t.reviewer.prompts).toHaveLength(9);
  expect(t.tracker.calls.filter((call) => call.op === "cardProject")).toHaveLength(6);
});

test("unresolved card project fails before review", async () => {
  const t = setup({
    connections: {
      one: {
        kind: "linear",
        workspace: "fake",
        team: "A",
        api_key_env: "TEST_KEY",
        states: { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" },
      },
    },
    projects: { p: { repo: tempDir(), connection: "one", spec: { rounds: 5 } } },
  });
  for (let round = 1; round <= 2; round++) {
    t.withStore((s) => {
      s.addSpecReview({
        card_id: "fake_A-3",
        round,
        verdict: "FAIL",
        reply: "VERDICT: FAIL",
        draft_sha256: `old${round}`,
        draft: "old",
      });
      seedSpecState(s, "fake_A-3", "FAIL", "old");
    });
  }
  const result = await t.spec("A-3");
  expect(result.err).toContain("cannot resolve A-3's project for spec.rounds");
  expect(t.reviewer.prompts).toHaveLength(0);
  expect(t.rows("fake_A-3")).toHaveLength(2);
});

test("unconfigured tracker project inherits global cap", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const t = setup({
    connections: {
      one: { kind: "linear", workspace: "fake", team: "A", api_key_env: "TEST_KEY", states },
    },
    spec: { rounds: 4 },
    projects: { p: { repo: tempDir(), connection: "one", spec: { rounds: 5 } } },
  });
  t.tracker.put("A-1", "Todo", undefined, undefined, { projectId: "other" });
  for (let i = 0; i < 4; i++) {
    t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
    expect((await t.spec("A-1")).err).not.toContain("refused spec-cap");
  }
  expect((await t.spec("A-1")).err).toContain("had 4 spec reviews");
  expect(t.reviewer.prompts).toHaveLength(4);
});

test("DEVD_PROJECT applies the scoped cap and stale context does not block global config", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const t = setup({
    connections: {
      one: { kind: "linear", workspace: "fake", team: "A", api_key_env: "TEST_KEY", states },
    },
    spec: { rounds: 4 },
    projects: {
      p: { repo: tempDir(), connection: "one", tracker_project: "Tracker P", spec: { rounds: 5 } },
    },
  });
  for (let i = 1; i <= 5; i++) {
    t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
    const path = t.draft(`draft ${i}`);
    expect(
      (await t.cli(["review", "spec", path, "--card", "A-1"], { DEVD_PROJECT: "p" })).err,
    ).not.toContain("refused spec-cap");
  }
  const r = await t.cli(["review", "spec", t.draft("draft six"), "--card", "A-1"], {
    DEVD_PROJECT: "p",
  });
  expect(r.err).toContain("had 5 spec reviews");
  expect(t.reviewer.prompts).toHaveLength(5);
  const other = setup({ spec: { rounds: 3 } });
  const review = await other.cli(["review", "spec", other.draft("draft"), "--card", "A-1"], {
    DEVD_PROJECT: "removed",
  });
  expect(review.code).toBe(0);
  expect(other.reviewer.prompts).toHaveLength(1);
});

test("missing tracker key waits until the cap is at risk", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const t = setup({
    connections: {
      one: { kind: "linear", workspace: "fake", team: "A", api_key_env: "MISSING_KEY", states },
    },
    spec: { rounds: 3 },
    projects: { p: { repo: tempDir(), connection: "one", spec: { rounds: 5 } } },
  });
  for (let i = 0; i < 2; i++) {
    t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
    expect((await t.spec("A-1")).err).not.toContain("MISSING_KEY");
  }
  const blocked = await t.spec("A-1");
  expect(blocked.err).toContain("MISSING_KEY");
  expect(t.reviewer.prompts).toHaveLength(2);
  expect(t.rows("fake_A-1")).toHaveLength(2);
});

test("ambiguous project mappings and unavailable connections fail at the cap boundary", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const connection = {
    kind: "linear",
    workspace: "fake",
    team: "A",
    api_key_env: "TEST_KEY",
    states,
  };
  const cases = [
    {
      config: {
        connections: { one: connection, other: { ...connection, api_key_env: "MISSING_KEY" } },
        projects: {
          p: {
            repo: tempDir(),
            connection: "one",
            tracker_project: "Tracker P",
            spec: { rounds: 5 },
          },
          q: { repo: tempDir(), connection: "other" },
        },
      },
      error: "MISSING_KEY",
      key: "fake_A-1",
    },
    {
      config: { projects: { p: { repo: tempDir(), spec: { rounds: 5 } } } },
      error: "cannot resolve A-1's project",
      key: "A-1",
    },
  ];
  for (const c of cases) {
    const t = setup(c.config);
    for (let i = 0; i < 2; i++) {
      t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
      await t.spec("A-1");
    }
    expect((await t.spec("A-1")).err).toContain(c.error);
    expect(t.reviewer.prompts).toHaveLength(2);
    expect(t.rows(c.key)).toHaveLength(2);
  }
});

test("a bare id that two workspaces read is refused before any review", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const connection = {
    kind: "linear",
    workspace: "fake",
    team: "A",
    api_key_env: "TEST_KEY",
    states,
  };
  const t = setup({
    connections: { one: connection, two: { ...connection, workspace: "fake-two" } },
    projects: {
      p: { repo: tempDir(), connection: "one", tracker_project: "Tracker P" },
      q: { repo: tempDir(), connection: "two", tracker_project: "Tracker P" },
    },
  });
  const res = await t.spec("A-1");
  expect(res.err).toContain("A-1 is read by more than one workspace");
  expect(t.reviewer.prompts).toHaveLength(0);
  expect(t.rows("fake_A-1")).toHaveLength(0);
});

test("equal caps need no tracker and tracker errors do not choose a fallback", async () => {
  const equal = setup({
    spec: { rounds: 3 },
    projects: { p: { repo: tempDir(), spec: { rounds: 3 } } },
  });
  for (let i = 0; i < 3; i++) {
    equal.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
    await equal.spec("A-1");
  }
  expect((await equal.spec("A-1")).err).toContain("had 3 spec reviews");
  expect(equal.reviewer.prompts).toHaveLength(3);
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const failing = setup({
    connections: {
      one: { kind: "linear", workspace: "fake", team: "A", api_key_env: "TEST_KEY", states },
    },
    projects: { p: { repo: tempDir(), connection: "one", spec: { rounds: 5 } } },
  });
  failing.tracker.failWith = { kind: "request-failed", detail: "fake tracker down" };
  for (let i = 0; i < 2; i++) {
    failing.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
    await failing.spec("A-1");
  }
  expect((await failing.spec("A-1")).err).toContain("fake tracker down");
  expect(failing.reviewer.prompts).toHaveLength(2);
});

async function selectedProjectCase(viaEnv: boolean, connected: boolean) {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const connection = {
    kind: "linear",
    workspace: "fake",
    team: "A",
    api_key_env: "TEST_KEY",
    states,
  };
  const t = setup({
    connections: { one: connection },
    spec: { rounds: 4 },
    projects: {
      p: { repo: tempDir(), ...(connected ? { connection: "one" } : {}), spec: { rounds: 5 } },
      q: { repo: tempDir(), connection: "one" },
    },
  });
  t.tracker.put("A-1", "Todo", undefined, undefined, { projectId: "unconfigured" });
  const review = (draft: string) => {
    const args = ["review", "spec", t.draft(draft), "--card", "A-1"];
    return t.cli(viaEnv ? args : [...args, "--project", "p"], viaEnv ? { DEVD_PROJECT: "p" } : {});
  };
  for (let round = 1; round <= 5; round++) {
    t.replies.push(`VERDICT: FAIL\n- [high] finding ${round} \`draft\``);
    expect((await review(`draft ${round}`)).err).not.toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(round);
  }
  expect((await review("draft six")).err).toContain("had 5 spec reviews");
  expect(t.reviewer.prompts).toHaveLength(5);
  if (!connected)
    expect(t.tracker.calls.filter((call) => call.op === "cardProject")).toHaveLength(0);
}

test("selected projects retain their caps when the tracker has no configured match", async () => {
  for (const viaEnv of [false, true]) {
    for (const connected of [false, true]) await selectedProjectCase(viaEnv, connected);
  }
});

async function selectedAmbiguousCase(viaEnv: boolean) {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const t = setup({
    connections: {
      one: { kind: "linear", workspace: "fake", team: "A", api_key_env: "TEST_KEY", states },
      two: { kind: "linear", workspace: "fake-two", team: "A", api_key_env: "TEST_KEY", states },
    },
    spec: { rounds: 4 },
    projects: {
      p: { repo: tempDir(), connection: "one", tracker_project: "Tracker P", spec: { rounds: 5 } },
      q: { repo: tempDir(), connection: "two", tracker_project: "Tracker P" },
      r: { repo: tempDir(), connection: "one", tracker_project: "different" },
    },
  });
  const review = (draft: string) => {
    const args = ["review", "spec", t.draft(draft), "--card", "A-1"];
    return t.cli(viaEnv ? args : [...args, "--project", "p"], viaEnv ? { DEVD_PROJECT: "p" } : {});
  };
  for (let round = 1; round <= 5; round++) {
    t.replies.push(`VERDICT: FAIL\n- [high] finding ${round} \`draft\``);
    expect((await review(`draft ${round}`)).err).not.toContain("refused spec-cap");
    expect(t.reviewer.prompts).toHaveLength(round);
  }
  expect((await review("draft six")).err).toContain("had 5 spec reviews");
  expect(t.reviewer.prompts).toHaveLength(5);
  expect((await t.spec("A-1", "--project", "r")).err).toContain("cannot resolve A-1's project");
}

test("a selected project disambiguates matching tracker projects", async () => {
  await selectedAmbiguousCase(false);
  await selectedAmbiguousCase(true);
});

test("selected connected project refuses tracker failures without falling back", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const t = setup({
    connections: {
      one: { kind: "linear", workspace: "fake", team: "A", api_key_env: "TEST_KEY", states },
    },
    spec: { rounds: 3 },
    projects: { p: { repo: tempDir(), connection: "one", spec: { rounds: 5 } } },
  });
  t.tracker.failWith = { kind: "request-failed", detail: "tracker unavailable" };
  for (let i = 0; i < 2; i++) {
    t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
    await t.spec("A-1", "--project", "p");
  }
  const blocked = await t.spec("A-1", "--project", "p");
  expect(blocked.err).toContain("tracker unavailable");
  expect(t.reviewer.prompts).toHaveLength(2);
  expect(t.rows("fake_A-1")).toHaveLength(2);
});

test("a selected matching card project ignores unavailable unrelated connections", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const connection = {
    kind: "linear",
    workspace: "fake",
    team: "A",
    api_key_env: "TEST_KEY",
    states,
  };
  const t = setup({
    connections: { other: { ...connection, api_key_env: "MISSING_KEY" }, one: connection },
    spec: { rounds: 3 },
    projects: {
      q: { repo: tempDir(), connection: "other" },
      p: { repo: tempDir(), connection: "one", tracker_project: "Tracker P", spec: { rounds: 5 } },
    },
  });
  for (let i = 0; i < 5; i++) {
    t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
    const result = await t.spec("A-1", "--project", "p");
    expect(result.err).not.toContain("MISSING_KEY");
    expect(t.reviewer.prompts).toHaveLength(i + 1);
  }
  expect((await t.spec("A-1", "--project", "p")).err).toContain("had 5 spec reviews");
});

test("session-selected project also requires tracker confirmation", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const connection = {
    kind: "linear",
    workspace: "fake",
    team: "A",
    api_key_env: "TEST_KEY",
    states,
  };
  const t = setup({
    connections: { other: { ...connection, api_key_env: "MISSING_KEY" }, one: connection },
    spec: { rounds: 3 },
    projects: {
      q: { repo: tempDir(), connection: "other" },
      p: { repo: tempDir(), connection: "one", tracker_project: "Tracker P", spec: { rounds: 5 } },
    },
  });
  t.withStore((s) =>
    s.insertSession({
      session_id: "s1",
      name: "tl:p",
      role: "tl",
      card_id: null,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "h",
      cwd: "/p",
      status: "running",
      started_at: 1,
    }),
  );
  for (let i = 0; i < 3; i++) {
    t.replies.push(`VERDICT: FAIL\n- [high] finding ${i} \`draft\``);
    const r = await t.cli(["review", "spec", t.draft(`draft ${i}`), "--card", "A-1"], {
      DEVD_SESSION_ID: "s1",
    });
    expect(r.err).not.toContain("MISSING_KEY");
    expect(t.reviewer.prompts).toHaveLength(i + 1);
  }
  t.tracker.put("A-1", "Todo", undefined, undefined, {
    projectId: "different",
    projectName: "Different",
  });
  const mismatch = await t.cli(["review", "spec", t.draft("mismatch"), "--card", "A-1"], {
    DEVD_SESSION_ID: "s1",
  });
  expect(mismatch.code).toBe(1);
  expect(t.reviewer.prompts).toHaveLength(3);
});

test("the first spec review binds the policy of the lead confirmed by the tracker", async () => {
  const states = { ready: "Ready", in_progress: "Started", in_review: "Review", done: "Done" };
  const chosen = { runner: "claude", provider: "anthropic", model: "claude-sonnet-5-5" };
  const t = setup({
    connections: {
      one: { kind: "linear", workspace: "fake", team: "A", api_key_env: "TEST_KEY", states },
    },
    model_registry: [{ alias: "lead-sonnet", provider: chosen.provider, model: chosen.model }],
    projects: {
      p: {
        repo: tempDir(),
        connection: "one",
        tracker_project: "Tracker P",
        lead_policy: {
          engineer: "lead-sonnet",
          verifier: "lead-sonnet",
          reviewers: { default: ["lead-sonnet"] },
        },
      },
      q: { repo: tempDir(), connection: "one", tracker_project: "tracker-q" },
      local: { repo: tempDir() },
    },
  });
  t.tracker.put("A-3", "Todo", undefined, undefined, { projectId: "somewhere-else" });
  expect((await t.spec("A-3", "--project", "p")).err).toContain(
    "did not confirm an owning tech lead",
  );
  expect(t.withStore((store) => store.leadPolicySnapshot("p", "fake_A-3"))).toBeNull();
  expect((await t.spec("A-1", "--project", "q")).err).toContain("belongs to project p");
  expect((await t.spec("A-1", "--project", "local")).err).toContain("belongs to project p");
  expect(t.withStore((store) => store.leadPolicySnapshot("local", "A-1"))).toBeNull();
  expect(t.reviewer.prompts).toHaveLength(0);
  const result = await t.spec("A-1");
  expect(result).toMatchObject({ code: 0, err: "" });
  expect(t.reviewer.prompts).toHaveLength(1);
  const captured = t.withStore((store) => store.leadPolicySnapshot("p", "fake_A-1"));
  expect(JSON.parse(captured?.policy ?? "null")).toEqual({
    engineer: chosen,
    verifier: chosen,
    reviewers: { default: [chosen] },
  });
  expect(t.withStore((store) => store.leadPolicySnapshot("q", "A-1"))).toBeNull();
});
