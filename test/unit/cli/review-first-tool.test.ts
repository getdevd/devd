/**
 * The default code reviewer of a one-machine install is the tool that did not write the card,
 * when Codex is logged in; Claude alone when it is not.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { reviewSettingsOf } from "../../../src/cli/ledger-of.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Config, type ReviewerSlot, type ReviewKind } from "../../../src/core/config.ts";
import { Store } from "../../../src/core/store.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { HQ_SSH, homeWith } from "../../helpers/hq-world.ts";

const CARD = "A-1";

type Probe = () => Promise<boolean>;

function setup(opts: {
  config?: object;
  runner?: "claude" | "codex" | null;
  saved?: boolean;
  probe: Probe;
}) {
  const clock = new FakeClock(1_000);
  const base = { connections: {}, projects: {}, ...opts.config };
  const home = homeWith(base);
  if (opts.runner !== null && opts.runner !== undefined) {
    const store = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!store.ok) throw new Error(store.error.kind);
    if (opts.saved) {
      const l = { runner: "claude", provider: "anthropic", model: "claude-sonnet-5-5" };
      const policy = { engineer: l, verifier: l, reviewers: { default: [l] } };
      store.value.captureLeadPolicy("p", CARD, JSON.stringify(policy));
    }
    store.value.insertSession({
      session_id: "s1",
      name: `eng:${CARD}`,
      role: "engineer",
      card_id: CARD,
      project: "p",
      machine: "hq",
      runtime: "claude",
      handle: "s1",
      cwd: "/w",
      status: "running",
      started_at: 1,
      launch_runner: opts.runner,
    });
    store.value.close();
  }
  let probes = 0;
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: fakeFactory({ one: new FakeTracker([{ id: "todo", name: "Todo" }]) }).factory,
    reviewer: () => {
      throw new Error("no reviewer");
    },
    codexLogin: () => {
      probes++;
      return opts.probe();
    },
    verifyResults: () => ({ find: () => null }),
    runner: () => {
      throw new Error("not used");
    },
    git: gitRunner,
    codeHost: () => {
      throw new Error("not used");
    },
    readStdin: async () => "",
  };
  const config = Config.parse(base);
  const settings = async (kind: ReviewKind = "code") => {
    const res = await reviewSettingsOf(deps, config, kind, null, CARD);
    if (!res.ok) throw new Error(res.error);
    return res.value;
  };
  return { settings, probes: () => probes };
}

const yes: Probe = async () => true;
const no: Probe = async () => false;
const boom: Probe = async () => {
  throw new Error("probe failed");
};

test("a Claude Engineer's card is reviewed by Codex first when Codex is logged in", async () => {
  const w = setup({ runner: "claude", probe: yes });
  const s = await w.settings();
  expect(s.tool).toBe("codex");
  expect(s.model).toBeNull();
  expect(s.rest).toEqual([{ tool: "claude", model: null }]);
  expect(w.probes()).toBe(1);
});

test("with Codex logged out, or a probe that fails, the review is Claude alone", async () => {
  for (const probe of [no, boom]) {
    const w = setup({ runner: "claude", probe });
    const s = await w.settings();
    expect(s.tool).toBe("claude");
    expect(s.rest).toBeUndefined();
    expect(w.probes()).toBe(1);
  }
});

test("a Codex Engineer's card is reviewed by Claude first, Codex second", async () => {
  const w = setup({ runner: "codex", probe: yes });
  const s = await w.settings();
  expect(s.tool).toBe("claude");
  expect(s.rest).toEqual([{ tool: "codex", model: null }]);
  const out = setup({ runner: "codex", probe: no });
  const alone = await out.settings();
  expect(alone.tool).toBe("claude");
  expect(alone.rest).toBeUndefined();
});

test("a card with no builder session is treated as written by Claude", async () => {
  const w = setup({ runner: null, probe: yes });
  const s = await w.settings();
  expect(s.tool).toBe("codex");
  expect(s.rest).toEqual([{ tool: "claude", model: null }]);
});

test("a set reviewer, machines, hq or another review kind keeps today's list and skips the probe", async () => {
  const backup: ReviewerSlot[] = [{ tool: "codex", model: null }];
  const cases: { config: object; kind: ReviewKind; model: string | null }[] = [
    { config: { reviewers: { default: [{ tool: "claude" }] } }, kind: "code", model: null },
    { config: { review_tool: "claude" }, kind: "code", model: null },
    { config: { review_model: "claude-opus-5-5" }, kind: "code", model: "claude-opus-5-5" },
    { config: { machines: { hq: { slots: 1 } } }, kind: "code", model: null },
    { config: { hq: HQ_SSH }, kind: "code", model: null },
    { config: {}, kind: "spec", model: null },
    { config: {}, kind: "pmv", model: null },
  ];
  for (const { config, kind, model } of cases) {
    const w = setup({ config, runner: "claude", probe: yes });
    const s = await w.settings(kind);
    expect(s.tool).toBe("claude");
    expect(s.model).toBe(model);
    expect(s.rest).toEqual(backup);
    expect(w.probes()).toBe(0);
  }
});

test("a saved reviewer policy of the card wins and skips the probe", async () => {
  const w = setup({
    config: {
      model_registry: [{ alias: "c", provider: "anthropic", model: "claude-sonnet-5-5" }],
      projects: {
        p: {
          repo: "/r",
          connection: "one",
          lead_policy: { engineer: "c", verifier: "c", reviewers: { default: ["c"] } },
        },
      },
      connections: {
        one: {
          kind: "linear",
          workspace: "w",
          team: "A",
          api_key_env: "K",
          states: { ready: "Todo", in_progress: "D", in_review: "R", done: "Done" },
        },
      },
    },
    runner: "claude",
    saved: true,
    probe: yes,
  });
  const s = await w.settings();
  expect(s.tool).toBe("claude");
  expect(s.model).toBe("claude-sonnet-5-5");
  expect(s.rest).toBeUndefined();
  expect(w.probes()).toBe(0);
});
