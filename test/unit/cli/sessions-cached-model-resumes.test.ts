import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import { fakeFactory } from "../../helpers/fake-tracker.ts";
import { fakeProbe, TEST_VERSION } from "../../helpers/preflight.ts";
import { NO_GIT, StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const ID = "00000000-0000-4000-8000-0000000000b1";

function setup() {
  const home = tempDir("devd-sessions-cached-fields-");
  mkdirSync(join(home, ".devd"));
  writeFileSync(
    join(home, ".devd", "config.json"),
    JSON.stringify({ claude_model: "claude-sonnet-5-5", projects: { p1: { repo: "/r/o/one" } } }),
  );
  const worktree = join(home, "wt");
  mkdirSync(worktree);
  const opened = Store.open(join(home, ".devd", "devd.db"), new FakeClock(2_000));
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  store.insertSession(
    {
      session_id: ID,
      name: "eng:A-1",
      role: "engineer",
      card_id: "A-1",
      project: "p1",
      machine: "hq",
      runtime: "fake",
      handle: ID,
      cwd: worktree,
      status: "running",
      started_at: 1_000,
      launch_model: "claude-opus-5-5",
    },
    {},
  );
  store.recordAutoResume(ID, "crash");
  store.recordAutoResume(ID, "crash");
  store.close();
  const runner = new StubRunner();
  runner.status_.set(ID, "running");
  const { factory } = fakeFactory({});
  return async (argv: readonly string[]) => {
    let out = "";
    const deps: CliDeps = {
      clock: new FakeClock(5_000),
      env: { HOME: home },
      cwd: home,
      out: (t) => {
        out += t;
      },
      err: () => {},
      which: () => null,
      probe: fakeProbe(),
      version: TEST_VERSION,
      tracker: factory,
      reviewer: () => {
        throw new Error("not used");
      },
      verifyResults: storedVerifyResults,
      runner: () => runner,
      git: () => NO_GIT,
      codeHost: () => {
        throw new Error("not used");
      },
      readStdin: async () => "",
    };
    const code = await main(argv, deps);
    return { code, out };
  };
}

describe("devd sessions lists the launch model and the auto-resume count", () => {
  test("--cached --json holds both stored values", async () => {
    const cli = setup();
    const res = await cli(["sessions", "--cached", "--json"]);
    expect(res.code).toBe(0);
    const row = JSON.parse(res.out).sessions[0];
    expect(row.launch_model).toBe("claude-opus-5-5");
    expect(row.auto_resumes).toBe(2);
  });
});
