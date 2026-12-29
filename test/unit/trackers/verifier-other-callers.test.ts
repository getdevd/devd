import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { FakeTracker, fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION, whichAll } from "../../helpers/preflight.ts";
import { seedSpecState } from "../../helpers/spec-pass.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const BODY = "## Goal\n\ng\n\n## Acceptance criteria\n\nC1 | kind: unit | assert: it works\n";
const STATES = [
  { id: "s-backlog", name: "Backlog" },
  { id: "s-todo", name: "Todo" },
  { id: "s-progress", name: "In Progress" },
  { id: "s-review", name: "In Review" },
  { id: "s-done", name: "Done" },
];
const config = {
  claude_model: "claude-opus-5-5",
  connections: {
    one: {
      kind: "linear",
      workspace: "w",
      team: "A",
      api_key_env: "KEY_ONE",
      states: { ready: "Todo", in_progress: "In Progress", in_review: "In Review", done: "Done" },
    },
  },
  projects: { P: { repo: "/p", connection: "one" } },
};

describe("a verifier session through devd spawn", () => {
  async function spawn(extraEnv: Record<string, string>) {
    const home = tempDir("devd-vspawn-");
    mkdirSync(join(home, ".devd"));
    writeFileSync(join(home, ".devd", "config.json"), JSON.stringify(config));
    writeFileSync(join(home, ".devd", "poll.env"), "KEY_ONE=fromfile\n");
    const clock = new FakeClock(5_000);
    const fake = new FakeTracker(STATES);
    fake.put("A-1", "Todo", "Work card", BODY);
    const { factory, built } = fakeFactory({ one: fake });
    const opened = Store.open(join(home, ".devd", "devd.db"), clock);
    if (!opened.ok) throw new Error(opened.error.kind);
    opened.value.insertSession({
      session_id: "v1",
      name: "ver:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "P",
      machine: "hq",
      runtime: "claude",
      handle: "v1",
      cwd: "/w",
      status: "running",
      started_at: 1,
      verifier: true,
    });
    opened.value.addSpecReview({
      card_id: "A-1",
      round: 1,
      verdict: "PASS",
      reply: "VERDICT: PASS",
      draft: BODY,
      draft_sha256: createHash("sha256").update(BODY).digest("hex"),
    });
    seedSpecState(opened.value, "A-1", "PASS", BODY);
    opened.value.close();
    let err = "";
    const deps: CliDeps = {
      clock,
      env: {
        HOME: home,
        DEVD_ROLE: "engineer",
        DEVD_SESSION_ID: "v1",
        DEVD_SESSION_SECRET: "test-secret",
        ...extraEnv,
      },
      cwd: home,
      out: () => undefined,
      err: (t) => {
        err += t;
      },
      which: whichAll,
      probe: fakeProbe(),
      version: TEST_VERSION,
      preflightFailures: async () => [],
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => new StubRunner(),
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(["spawn", "engineer", "--card", "A-1", "--project", "P"], deps);
    return { code, err, built };
  }

  test("gets no key from poll.env, while the same call with the key in env reaches the tracker", async () => {
    const control = await spawn({ KEY_ONE: "fromenv" });
    expect(control.built.map((b) => b.apiKey)).toContain("fromenv");
    const res = await spawn({});
    expect(res.code).not.toBe(0);
    expect(res.built).toEqual([]);
  });
});
