/** HQ confirms a first legacy spec review without letting the worker choose issue ownership. */
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { hashSessionSecret } from "../../../src/sessions/secret.ts";
import { FakeSpecReviewer } from "../../helpers/fake-reviewer.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { depsFor, HQ_SSH, HqWorld, homeWith, SESSION_ENV, SID } from "../../helpers/hq-world.ts";
import { tempDir } from "../../helpers/tmp.ts";

const USAGE = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };

function world(projectId: string | null, authenticated = true) {
  const clock = new FakeClock(1_000);
  const hq = new HqWorld(clock);
  expect(hq.store((s) => typeof s.leadPolicySnapshot)).toBe("function");
  const config = {
    model_registry: [
      { alias: "shared", provider: "anthropic", model: "claude-sonnet-5-5" },
      { alias: "trial", provider: "openai", runner: "codex", model: "gpt-6" },
    ],
    review_model: "shared",
    connections: {
      c: {
        kind: "linear",
        workspace: "w",
        team: "MOX",
        api_key_env: "K",
        states: { ready: "Todo", in_progress: "Doing", in_review: "Review", done: "Done" },
      },
    },
    projects: {
      legacy: { repo: "/repo", connection: "c", tracker_project: "legacy" },
      governed: {
        repo: "/other",
        connection: "c",
        tracker_project: "governed",
        lead_policy: {
          engineer: "trial",
          verifier: "trial",
          reviewers: { default: ["trial"] },
        },
      },
    },
  };
  writeFileSync(join(hq.home, ".devd", "config.json"), JSON.stringify(config));
  writeFileSync(join(hq.home, ".devd", "poll.env"), "K=fixture-key\n");
  const tracker = new FakeTracker([{ id: "todo", name: "Todo" }]);
  tracker.put("MOX-2", "Todo", "T", "", { projectId });
  hq.tracker = fakeFactory({ c: tracker }).factory;
  const lead: Parameters<Store["insertSession"]>[0] = {
    session_id: SID,
    name: "tl:legacy",
    role: "tl",
    card_id: null,
    project: "legacy",
    machine: "w1",
    runtime: "claude",
    handle: SID,
    cwd: "/work",
    status: "running",
    started_at: 1,
    secret_hash: hashSessionSecret(SESSION_ENV.DEVD_SESSION_SECRET),
  };
  hq.store((s) => {
    s.deleteSession(SID);
    s.insertSession(lead);
  });
  const home = homeWith({ ...config, hq: HQ_SSH });
  const local = Store.open(join(home, ".devd", "devd.db"), clock);
  if (!local.ok) throw new Error(local.error.kind);
  local.value.insertSession(lead);
  local.value.close();
  const cwd = tempDir();
  const draft = join(cwd, "draft.md");
  writeFileSync(
    draft,
    "# Draft\n\n## Open decisions\n\nnone\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: Works.\n",
  );
  const reviewer = new FakeSpecReviewer(() => ok({ message: "VERDICT: PASS", usage: USAGE }));
  let stderr = "";
  const deps = {
    ...depsFor(
      {
        home,
        clock,
        transport: hq,
        env: {
          ...SESSION_ENV,
          DEVD_ROLE: "tl",
          DEVD_CARD: "",
          DEVD_PROJECT: "legacy",
          DEVD_SESSION_SECRET: authenticated ? SESSION_ENV.DEVD_SESSION_SECRET : "invalid",
        },
      },
      () => {},
      (t) => {
        stderr += t;
      },
    ),
    cwd,
    reviewer: reviewer.factory(),
  };
  const spec = () =>
    main(["review", "spec", draft, "--card", "MOX-2", "--project", "legacy"], deps);
  return { hq, reviewer, spec, error: () => stderr };
}

test("a first worker-relayed spec review uses shared settings for the HQ-confirmed legacy lane", async () => {
  const w = world("legacy");
  expect(w.hq.store((s) => s.newestEngineerSession("w_MOX-2"))).toBeNull();
  expect(w.hq.store((s) => s.leadPolicySnapshot("legacy", "w_MOX-2"))).toBeNull();
  expect({ code: await w.spec(), stderr: w.error() }).toEqual({ code: 0, stderr: "" });
  expect(w.reviewer.toolsGiven).toEqual(["claude", "codex"]);
  expect(w.reviewer.modelsGiven).toEqual(["claude-sonnet-5-5", "latest"]);
  expect(w.reviewer.prompts).toHaveLength(1);
  expect(w.hq.store((s) => s.leadPolicySnapshot("legacy", "w_MOX-2"))).toBeNull();
  expect(w.hq.store((s) => s.leadPolicySnapshot("governed", "MOX-2"))).toBeNull();
});

test.each(["governed", "unmapped", null])(
  "an unconfirmed or governed %s issue cannot fall back through a legacy worker lane",
  async (project) => {
    const w = world(project);
    expect(await w.spec()).toBe(1);
    expect(w.error()).toContain("run this review on the configured spec evidence host");
    expect(w.reviewer.toolsGiven).toEqual([]);
    expect(w.hq.store((s) => s.leadPolicySnapshot("legacy", "w_MOX-2"))).toBeNull();
    expect(w.hq.store((s) => s.leadPolicySnapshot("governed", "MOX-2"))).toBeNull();
  },
);

test("an unauthenticated relay receives no legacy settings or policy snapshot", async () => {
  const w = world("legacy", false);
  expect(await w.spec()).toBe(1);
  expect(w.reviewer.toolsGiven).toEqual([]);
  expect(w.hq.store((s) => s.leadPolicySnapshot("legacy", "w_MOX-2"))).toBeNull();
});
