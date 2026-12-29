import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const START = 1_800_000_000_000;
const never = (what: string) => () => {
  throw new Error(`never reaches ${what}`);
};

test("a scan that exits 2 records a tick.error that names the scan target and the exit text", async () => {
  const home = tempDir();
  const dir = join(home, ".devd");
  mkdirSync(dir, { recursive: true });
  const clock = new FakeClock(START);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error("store");
  const store = opened.value;
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new StubRunner(),
    lockDir: join(home, "locks"),
    rolesDir: join(home, "roles"),
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: home },
    cwd: home,
    out: () => {},
    err: () => {},
    which: () => null,
    tracker: never("a tracker"),
    reviewer: never("a reviewer"),
    verifyResults: storedVerifyResults,
    runner: never("a session"),
    git: gitRunner,
    codeHost: never("a code host"),
    readStdin: async () => "",
    tick: {
      seams: {
        scan: async () => ({
          exitCode: 2,
          stdout: "",
          stderr: "ssh: connect to host box1 timed out\nmore",
        }),
        raiseCap: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
        tell: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      },
    },
  };
  const config = { machines: { hq: { slots: 3 } }, projects: { p: { repo: "/r/p" } } };
  await tickPass(deps, config, life, main);
  const errors = store
    .eventsOfKind("tick.error")
    .map((e) => z.object({ stage: z.string(), error: z.string() }).parse(e.data))
    .filter((e) => e.stage === "scan");
  expect(errors).toHaveLength(1);
  const text = errors[0]?.error ?? "";
  expect(text).toContain("scan exited 2");
  expect(text).toContain("devd scan --tl p");
  expect(text).toContain("ssh: connect to host box1 timed out");
  expect(text).not.toContain("more");
});
