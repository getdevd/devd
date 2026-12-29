import { expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { SessionRef } from "../../../src/sessions/runner.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const EMPTY: CommandResult = { exitCode: 0, stdout: '{"rows":[]}', stderr: "" };

test("a tick pass looks at a running TL and a running EM, and never at an Engineer", async () => {
  const dir = tempDir();
  const clock = new FakeClock(1_700_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  const rows: [string, string, "tl" | "em" | "engineer"][] = [
    ["tl-id", "tl:p", "tl"],
    ["em-id", "em", "em"],
    ["eng-id", "eng:A-1", "engineer"],
  ];
  for (const [id, name, role] of rows)
    store.insertSession({
      session_id: id,
      name,
      role,
      card_id: role === "engineer" ? "A-1" : null,
      project: role === "em" ? null : "p",
      machine: "hq",
      runtime: "fake",
      handle: name,
      cwd: "/w",
      status: "running",
      started_at: 1_000,
    });
  const read: string[] = [];
  class Spy extends StubRunner {
    // The audit also reads each pane, so the nudge is told apart by its idle read.
    override async pane() {
      return ok("quiet");
    }
    override async idle(s?: SessionRef) {
      read.push(s?.sessionId ?? "");
      return ok(0);
    }
  }
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new Spy(),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
  };
  const never = (what: string) => () => {
    throw new Error(`never reaches ${what}`);
  };
  const deps: CliDeps = {
    clock,
    env: { HOME: dir },
    cwd: dir,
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
        scan: async () => EMPTY,
        raiseCap: async () => EMPTY,
        spawn: async () => EMPTY,
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
        tell: async () => EMPTY,
      },
    },
  };
  await tickPass(deps, { projects: { p: { repo: "/r/p" } } }, life, main);
  expect(read.sort()).toEqual(["em-id", "tl-id"]);
  store.close();
});
