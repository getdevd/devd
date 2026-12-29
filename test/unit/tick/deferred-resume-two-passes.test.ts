/** A tick pass that meets a Deferred card read records no tick.error; the next pass delivers the resume. */
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { CliDeps } from "../../../src/cli/deps.ts";
import { main } from "../../../src/cli/router.ts";
import { tickPass } from "../../../src/cli/tick.ts";
import { FakeClock } from "../../../src/core/clock.ts";
import { Deferred } from "../../../src/core/deferred.ts";
import { ok } from "../../../src/core/result.ts";
import { Store } from "../../../src/core/store.ts";
import { storedVerifyResults } from "../../../src/gates/review/verify-results.ts";
import type { LifecycleDeps } from "../../../src/sessions/lifecycle.ts";
import type { CommandResult } from "../../../src/tick/types.ts";
import { gitRunner } from "../../../src/vcs/git.ts";
import { insertOpen } from "../../helpers/open-card.ts";
import { StubRunner } from "../../helpers/stub-runner.ts";
import { tempDir } from "../../helpers/tmp.ts";

const SID = "00000000-0000-4000-8000-0000000000c1";

test("the second pass delivers the resume that the first pass deferred", async () => {
  const dir = tempDir();
  const clock = new FakeClock(1_800_000_000_000);
  const opened = Store.open(join(dir, "devd.db"), clock);
  if (!opened.ok) throw new Error(opened.error.kind);
  const store = opened.value;
  insertOpen(store, {
    session_id: SID,
    name: "eng:A-1",
    role: "engineer",
    card_id: "A-1",
    project: "p",
    machine: "hq",
    runtime: "fake",
    handle: "h",
    cwd: tempDir(),
    status: "running",
    started_at: clock.now() - 3_600_000,
  });
  store.recordSessionExit(SID, null);
  store.addMessage({
    kind: "session-tell",
    type: "message",
    from: "tl:p",
    to: "eng:A-1",
    text: "hello",
  });
  const starts: string[] = [];
  class Runner extends StubRunner {
    override async resume(ref: { sessionId: string }) {
      starts.push(ref.sessionId);
      return ok(undefined);
    }
  }
  let defer = true;
  let refreshes = 0;
  const life: LifecycleDeps = {
    store,
    clock,
    runner: new Runner(),
    lockDir: join(dir, "locks"),
    rolesDir: join(dir, "roles"),
    refreshCard: async () => {
      refreshes++;
      if (defer) throw new Deferred("the pass already started 6 reads");
      return null;
    },
  };
  const reply = (stdout: string): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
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
        scan: async () => reply(JSON.stringify({ rows: [] })),
        raiseCap: async () => reply(""),
        spawn: async () => reply(""),
        worker: {
          live: async () => ok({ result: "ok", sessions: [], foreign: [], load1: 0, cores: 1 }),
          stopUnit: async () => ok({ result: "stopped", session_id: "s" }),
        },
        tell: async () => reply(""),
      },
    },
  };
  const config = { projects: { p: { repo: "/r/p" } } };
  await tickPass(deps, config, life, main);
  expect(store.eventsOfKind("tick.error")).toHaveLength(0);
  expect(refreshes).toBe(1);
  expect(starts).toHaveLength(0);
  defer = false;
  clock.advance(60_000);
  await tickPass(deps, config, life, main);
  expect(store.eventsOfKind("tick.error")).toHaveLength(0);
  expect(starts).toEqual([SID]);
  store.close();
});
